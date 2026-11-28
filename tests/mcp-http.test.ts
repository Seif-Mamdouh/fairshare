import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import request from "supertest";
import { createServer } from "node:http";
import { convertRewrites } from "@vercel/routing-utils";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { localDatabase } from "../server/db";
import { createApp } from "../server/app";
const auth = (key: string) => ({ Authorization: `Bearer ${key}` });
const rpc = (method: string, params: unknown = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const init = rpc("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "fairshare-test", version: "1.0.0" },
});
async function setup() {
  const db = await localDatabase();
  for (const sql of (await readFile("server/schema.sql", "utf8"))
    .split(";")
    .filter((s) => s.trim()))
    await db.query(sql);
  const app = createApp(db, { banking: null }),
    http = request(app);
  const owner = (await http.post("/api/workspace").send({}).expect(201)).body;
  const groups: any[] = [];
  for (const name of ["First private group", "Second private group"]) {
    const group = (
      await http
        .post("/api/groups")
        .set(auth(owner.token))
        .send({ name, currency: "USD" })
        .expect(201)
    ).body;
    const agent = (
      await http
        .post(`/api/groups/${group.id}/agents`)
        .set(auth(owner.token))
        .send({ name: "Receipt assistant" })
        .expect(201)
    ).body;
    const detail = (
      await http
        .get(`/api/groups/${group.id}`)
        .set(auth(owner.token))
        .expect(200)
    ).body;
    groups.push({ group, agent, detail });
  }
  const post = (key: string, body: object) =>
    http
      .post("/api/mcp")
      .set(auth(key))
      .set("Accept", "application/json, text/event-stream")
      .send(body);
  return { db, app, http, owner, groups, post };
}

test("hosted MCP initializes and lists the same bounded tools without transport sessions", async () => {
  const s = await setup();
  try {
    const key = s.groups[0].agent.key;
    const initialized = await s.post(key, init).expect(200);
    assert.equal(initialized.body.result.serverInfo.name, "fairshare-receipts");
    assert.equal(initialized.headers["mcp-session-id"], undefined);
    assert.match(initialized.headers["content-type"], /application\/json/);
    await s
      .post(key, { jsonrpc: "2.0", method: "notifications/initialized" })
      .expect(202);
    const list = await s.post(key, rpc("tools/list")).expect(200);
    assert.deepEqual(list.body.result.tools.map((t: any) => t.name).sort(), [
      "create_receipt_upload_link",
      "finalize_receipts",
      "get_group_context",
      "get_receipt_status",
      "list_receipt_drafts",
      "list_receipts",
      "reject_receipt_draft",
      "submit_receipt",
      "update_expense",
      "update_receipt_draft",
      "void_expense",
    ]);
    assert.equal(
      list.body.result.tools.find((t: any) => t.name === "submit_receipt")
        .annotations.idempotentHint,
      true,
    );
    const malformed = await s.post(key, { jsonrpc: "invalid" }).expect(400);
    assert.ok(malformed.body.error);
    const unknown = await s.post(key, rpc("invented/method")).expect(200);
    assert.equal(unknown.body.error.code, -32601);
    await s.http
      .post("/api/mcp")
      .set(auth(key))
      .set("Accept", "text/plain")
      .send(init)
      .expect(406);
    await s
      .post(key, rpc("tools/list"))
      .set("MCP-Protocol-Version", "1900-01-01")
      .expect(400);
    await s.http.get("/api/mcp").set(auth(key)).expect(405);
    await s.http.delete("/api/mcp").set(auth(key)).expect(405);
  } finally {
    await s.db.close();
  }
});

test("MCP reauthenticates each request, rejects workspace/cookie/query credentials, and preserves origin checks", async () => {
  const s = await setup();
  try {
    const { group, agent } = s.groups[0];
    await s.http.post("/api/mcp").send(init).expect(401);
    await s.post(s.owner.token, init).expect(401);
    await s.http
      .post("/api/mcp")
      .set("Cookie", `fairshare_session=${agent.key}`)
      .send(init)
      .expect(401);
    await s.http
      .post(`/api/mcp?token=${encodeURIComponent(agent.key)}`)
      .send(init)
      .expect(401);
    await s.http
      .post("/api/mcp?unexpected=1")
      .set(auth(agent.key))
      .send(init)
      .expect(400);
    await s
      .post(agent.key, init)
      .set("Origin", "https://attacker.example")
      .expect(403);
    await s.http
      .options("/api/mcp")
      .set("Origin", "https://attacker.example")
      .expect(403);
    const preflight = await s.http
      .options("/api/mcp")
      .set("Origin", "http://localhost:8081")
      .expect(204);
    assert.match(
      preflight.headers["access-control-allow-headers"],
      /MCP-Protocol-Version/,
    );
    await s.post(agent.key, init).expect(200);
    await s.http
      .delete(`/api/groups/${group.id}/agents/${agent.id}`)
      .set(auth(s.owner.token))
      .expect(200);
    await s.post(agent.key, rpc("tools/list")).expect(401);
    await s
      .post(
        agent.key,
        rpc("tools/call", { name: "get_group_context", arguments: {} }),
      )
      .expect(401);
  } finally {
    await s.db.close();
  }
});

test("official MCP client calls hosted tools across isolated groups and idempotent human-review receipts", async () => {
  const s = await setup();
  const server = s.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as { port: number };
  const clients: Client[] = [];
  try {
    for (const { agent } of s.groups) {
      const client = new Client({
        name: "official-sdk-check",
        version: "1.0.0",
      });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${address.port}/api/mcp`),
          { requestInit: { headers: auth(agent.key) } },
        ),
      );
      clients.push(client);
    }
    const result = (value: any) => JSON.parse(value.content[0].text);
    const context = result(
      await clients[0].callTool({ name: "get_group_context", arguments: {} }),
    );
    assert.equal(context.group.id, s.groups[0].group.id);
    assert.deepEqual(Object.keys(context.group).sort(), [
      "currency",
      "id",
      "name",
    ]);
    assert.deepEqual(Object.keys(context.members[0]).sort(), ["id", "name"]);
    assert.equal(
      JSON.stringify(context).includes(s.groups[1].group.name),
      false,
    );
    assert.ok(
      (
        await s.db.query("SELECT last_used_at FROM agents WHERE id=$1", [
          s.groups[0].agent.id,
        ])
      ).rows[0].last_used_at,
    );
    const receipt = {
      sourceId: "mcp-draft",
      title: "Reviewed dinner",
      amountMinor: 1234,
      currency: "USD",
      paidBy: context.members[0].id,
      splits: [{ memberId: context.members[0].id, amountMinor: 1234 }],
      spentOn: "2026-11-10",
      category: "Food & drink",
    };
    const submitted = result(
      await clients[0].callTool({ name: "submit_receipt", arguments: receipt }),
    );
    assert.equal(submitted.status, "pending");
    const replay = result(
      await clients[0].callTool({ name: "submit_receipt", arguments: receipt }),
    );
    assert.equal(replay.id, submitted.id);
    assert.equal(replay.replayed, true);
    assert.equal(
      (await s.db.query("SELECT count(*)::int n FROM expenses")).rows[0].n,
      0,
    );
    const changed = await clients[0].callTool({
      name: "submit_receipt",
      arguments: { ...receipt, title: "Changed" },
    });
    assert.equal(changed.isError, true);
    assert.equal(result(changed).status, 409);
    const own = result(
      await clients[0].callTool({
        name: "get_receipt_status",
        arguments: { receiptId: submitted.id },
      }),
    );
    assert.equal(own.id, submitted.id);
    const other = await clients[1].callTool({
      name: "get_receipt_status",
      arguments: { receiptId: submitted.id },
    });
    assert.equal(other.isError, true);
    assert.equal(result(other).status, 404);
    const foreignMembers = await clients[1].callTool({
      name: "submit_receipt",
      arguments: receipt,
    });
    assert.equal(foreignMembers.isError, true);
    assert.equal(result(foreignMembers).status, 400);
    const invalid = await clients[0].callTool({
      name: "submit_receipt",
      arguments: { ...receipt, amountMinor: -1 },
    });
    assert.equal(invalid.isError, true);
    const drafts = result(
      await clients[0].callTool({ name: "list_receipt_drafts", arguments: {} }),
    );
    assert.equal(drafts.receipts[0].id, submitted.id);
    assert.equal(drafts.receipts[0].payload.amountMinor, 1234);
    assert.deepEqual(
      result(
        await clients[1].callTool({
          name: "list_receipt_drafts",
          arguments: {},
        }),
      ).receipts,
      [],
    );
    for (const args of [
      { receiptIds: [submitted.id] },
      { receiptIds: [submitted.id], userConfirmed: false },
    ]) {
      assert.equal(
        (
          await clients[0].callTool({
            name: "finalize_receipts",
            arguments: args,
          })
        ).isError,
        true,
      );
    }
    const finalize = {
      name: "finalize_receipts",
      arguments: { receiptIds: [submitted.id], userConfirmed: true },
    };
    assert.equal(result(await clients[1].callTool(finalize)).status, 404);
    const posted = await Promise.all([
      clients[0].callTool(finalize),
      clients[0].callTool(finalize),
    ]);
    const first = result(posted[0]).receipts[0],
      second = result(posted[1]).receipts[0];
    assert.equal(first.status, "approved");
    assert.equal(first.expenseId, second.expenseId);
    assert.deepEqual([first.replayed, second.replayed].sort(), [false, true]);
    const expenses = (await s.db.query("SELECT * FROM expenses")).rows;
    assert.equal(expenses.length, 1);
    assert.equal(expenses[0].amount_minor, receipt.amountMinor);
    assert.equal(expenses[0].paid_by, receipt.paidBy);
    assert.deepEqual(expenses[0].splits, receipt.splits);
    assert.equal(expenses[0].created_by, s.owner.user.id);
    assert.deepEqual(
      result(
        await clients[0].callTool({
          name: "list_receipt_drafts",
          arguments: {},
        }),
      ).receipts,
      [],
    );
    assert.equal(
      result(
        await clients[0].callTool({
          name: "get_receipt_status",
          arguments: { receiptId: submitted.id },
        }),
      ).expense_id,
      first.expenseId,
    );
    const after = (await clients[0].listTools()).tools;
    assert.equal(
      after.some((t) => /bank|approve|password|phone|settle/.test(t.name)),
      false,
    );
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    await s.db.close();
  }
});

test("MCP respects the existing shared agent request quota", async () => {
  const s = await setup();
  try {
    const key = s.groups[0].agent.key;
    // One successful REST request establishes the same quota consumed by MCP.
    await s.http.get("/api/v1/agent/context").set(auth(key)).expect(200);
    await s.db.query("UPDATE rate_limits SET hits=120");
    await s.post(key, init).expect(429);
  } finally {
    await s.db.close();
  }
});

test("MCP edits posted bills in place, splits exact cents, detects conflicts and voids without duplicates", async () => {
  const s = await setup();
  try {
    const { agent, group, detail } = s.groups[0];
    const call = async (name: string, args: object) => {
      const response = await s
        .post(agent.key, rpc("tools/call", { name, arguments: args }))
        .expect(200);
      return JSON.parse(response.body.result.content[0].text);
    };
    const payer = detail.members[0].id,
      ids = [payer];
    for (const name of ["Ali", "Sebastian"])
      ids.push(
        (
          await s.http
            .post(`/api/groups/${group.id}/members`)
            .set(auth(s.owner.token))
            .send({ name })
            .expect(201)
        ).body.id,
      );
    const draftIds = [];
    for (const month of ["10", "11"]) {
      const draft = await call("submit_receipt", {
        sourceId: `internet-${month}`,
        title: `Internet ${month}`,
        amountMinor: 8000,
        currency: "USD",
        paidBy: payer,
        splits: [{ memberId: payer, amountMinor: 8000 }],
        spentOn: `2026-${month}-01`,
      });
      draftIds.push(draft.id);
    }
    await call("finalize_receipts", {
      receiptIds: draftIds,
      userConfirmed: true,
    });
    const before = (await call("list_receipts", { status: "approved" }))
      .receipts;
    assert.equal(before.length, 2);
    for (const r of before) {
      const args = {
        expenseId: r.expense.id,
        expectedRevision: r.expense.revision,
        userConfirmed: true,
        changes: {},
        equalSplitMemberIds: ids,
      };
      const updated = await call("update_expense", args);
      assert.equal(updated.id, r.expense.id);
      assert.equal(updated.amountMinor, 8000);
      assert.equal(updated.paidBy, payer);
      assert.deepEqual(
        updated.splits.map((x: any) => x.amountMinor).sort(),
        [2666, 2667, 2667],
      );
      assert.deepEqual(
        updated.splits.map((x: any) => x.memberId),
        [...ids].sort(),
      );
      assert.equal((await call("update_expense", args)).replayed, true);
      const current = await call("get_receipt_status", { receiptId: r.id });
      assert.deepEqual(
        current.expense,
        Object.fromEntries(
          Object.entries(updated).filter(([k]) => k !== "replayed"),
        ),
      );
      assert.equal(
        (
          await call("update_expense", {
            ...args,
            equalSplitMemberIds: undefined,
            changes: { title: "Stale change" },
          })
        ).status,
        409,
      );
    }
    const view = (
      await s.http
        .get(`/api/groups/${group.id}`)
        .set(auth(s.owner.token))
        .expect(200)
    ).body;
    assert.equal(view.expenses.length, 2);
    for (const id of ids) {
      const share = [...ids].sort().indexOf(id) < 2 ? 2667 : 2666;
      assert.equal(view.balances[id], (id === payer ? 16000 : 0) - share * 2);
    }
    const current = (
      await call("get_receipt_status", { receiptId: before[0].id })
    ).expense;
    const base = {
      expenseId: current.id,
      expectedRevision: current.revision,
      userConfirmed: true,
    };
    assert.equal(
      (
        await call("update_expense", {
          ...base,
          changes: { amountMinor: 9000 },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call("update_expense", {
          ...base,
          changes: {},
          equalSplitMemberIds: [s.groups[1].detail.members[0].id],
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call("update_expense", {
          ...base,
          changes: { splits: current.splits },
          equalSplitMemberIds: ids,
        })
      ).status,
      400,
    );
    const race = await Promise.all(
      ["Corrected A", "Corrected B"].map((title) =>
        call("update_expense", { ...base, changes: { title } }),
      ),
    );
    assert.equal(race.filter((r) => r.status === 409).length, 1);
    assert.equal(race.filter((r) => r.id === current.id).length, 1);
    assert.equal((await call("void_expense", base)).status, 409);
    const fresh = (
      await call("get_receipt_status", { receiptId: before[0].id })
    ).expense;
    const voidArgs = { ...base, expectedRevision: fresh.revision };
    const voided = await call("void_expense", voidArgs);
    assert.equal(voided.voided, true);
    assert.equal((await call("void_expense", voidArgs)).replayed, true);
    assert.equal(
      (
        await call("update_expense", {
          ...voidArgs,
          changes: { title: "Restore" },
        })
      ).status,
      409,
    );
    // Retrying finalization never creates a replacement for the voided expense.
    assert.equal(
      (
        await call("finalize_receipts", {
          receiptIds: [before[0].id],
          userConfirmed: true,
        })
      ).receipts[0].expenseId,
      current.id,
    );
    const after = (
      await s.http
        .get(`/api/groups/${group.id}`)
        .set(auth(s.owner.token))
        .expect(200)
    ).body;
    assert.equal(after.expenses.length, 2);
    assert.equal(after.expenses.filter((e: any) => e.voided_at).length, 1);
    for (const id of ids)
      assert.equal(after.balances[id], view.balances[id] / 2);
  } finally {
    await s.db.close();
  }
});

test("draft corrections preserve source and image, reject duplicates, and keep agent ownership boundaries", async () => {
  const s = await setup();
  try {
    const { agent, group, detail } = s.groups[0];
    const call = (path: string, body: object, key = agent.key) =>
      s.http
        .post("/api/v1/agent" + path)
        .set(auth(key))
        .send(body);
    const payer = detail.members[0].id;
    const original = {
      sourceId: "editable",
      title: "Draft",
      amountMinor: 8000,
      currency: "USD",
      paidBy: payer,
      splits: [{ memberId: payer, amountMinor: 8000 }],
      spentOn: "2026-10-01",
      notes: "Original",
      imageData: "data:image/png;base64,iVBORw0KGgo=",
    };
    const id = (await call("/receipts", original).expect(201)).body.id;
    const get = async () =>
      (
        await s.http
          .get(`/api/v1/agent/receipts/${id}`)
          .set(auth(agent.key))
          .expect(200)
      ).body;
    const r = await get(),
      base = {
        receiptId: id,
        expectedRevision: r.revision,
        userConfirmed: true,
      };
    const peer = (
      await s.http
        .post(`/api/groups/${group.id}/agents`)
        .set(auth(s.owner.token))
        .send({ name: "Another agent" })
        .expect(201)
    ).body;
    for (const key of [peer.key, s.groups[1].agent.key]) {
      assert.deepEqual(
        (await call("/receipts/list", {}, key).expect(200)).body.receipts,
        [],
      );
      await call(
        "/receipts/update",
        { ...base, changes: { title: "No access" } },
        key,
      ).expect(404);
      await call("/receipts/reject", base, key).expect(404);
    }
    await call("/receipts/update", {
      ...base,
      userConfirmed: false,
      changes: { title: "No" },
    }).expect(400);
    await call("/receipts/reject", {
      receiptId: id,
      expectedRevision: r.revision,
    }).expect(400);
    await call("/receipts/update", {
      ...base,
      changes: { sourceId: "changed" },
    }).expect(400);
    await call("/receipts/update", {
      ...base,
      changes: { imageData: "changed" },
    }).expect(400);
    const args = {
      ...base,
      changes: { title: "Corrected", notes: "Checked", amountMinor: 9000 },
      equalSplitMemberIds: [payer],
    };
    const updated = (await call("/receipts/update", args).expect(200)).body;
    assert.equal(updated.payload.sourceId, original.sourceId);
    assert.equal(updated.payload.amountMinor, 9000);
    assert.equal(updated.payload.splits[0].amountMinor, 9000);
    assert.equal(updated.has_image, true);
    assert.equal(
      (await s.db.query("SELECT image_data FROM receipts WHERE id=$1", [id]))
        .rows[0].image_data,
      original.imageData,
    );
    assert.equal(
      (await call("/receipts/update", args).expect(200)).body.replayed,
      true,
    );
    await call("/receipts/update", {
      ...base,
      changes: { title: "Stale" },
    }).expect(409);
    await call("/receipts/reject", base).expect(409);
    await call("/receipts", original).expect(409);
    const posted = (
      await call("/receipts/finalize", {
        receiptIds: [id],
        userConfirmed: true,
      }).expect(200)
    ).body.receipts[0];
    await call("/receipts/update", {
      ...args,
      expectedRevision: updated.revision,
    }).expect(409);
    await call("/receipts/reject", {
      ...base,
      expectedRevision: updated.revision,
    }).expect(409);
    const expense = (await get()).expense;
    assert.equal(expense.amountMinor, 9000);
    assert.equal(expense.id, posted.expenseId);
    const expArgs = {
      expenseId: expense.id,
      expectedRevision: expense.revision,
      userConfirmed: true,
    };
    for (const key of [peer.key, s.groups[1].agent.key]) {
      await call(
        "/expenses/update",
        { ...expArgs, changes: { title: "No access" } },
        key,
      ).expect(404);
      await call("/expenses/void", expArgs, key).expect(404);
    }
    const manual = (
      await s.http
        .post(`/api/groups/${group.id}/expenses`)
        .set(auth(s.owner.token))
        .send({
          title: "Manual",
          amountMinor: 100,
          paidBy: payer,
          splits: [{ memberId: payer, amountMinor: 100 }],
          spentOn: "2026-10-01",
        })
        .expect(201)
    ).body;
    await call("/expenses/void", { ...expArgs, expenseId: manual.id }).expect(
      404,
    );
    const duplicate = (
      await call("/receipts", { ...original, sourceId: "editable-v2" }).expect(
        201,
      )
    ).body.id;
    const dup = (
      await s.http
        .get(`/api/v1/agent/receipts/${duplicate}`)
        .set(auth(agent.key))
        .expect(200)
    ).body;
    const rejection = {
      receiptId: dup.id,
      expectedRevision: dup.revision,
      userConfirmed: true,
    };
    assert.equal(
      (await call("/receipts/reject", rejection).expect(200)).body.status,
      "rejected",
    );
    assert.equal(
      (await call("/receipts/reject", rejection).expect(200)).body.replayed,
      true,
    );
    await call("/receipts/finalize", {
      receiptIds: [dup.id],
      userConfirmed: true,
    }).expect(409);
    assert.equal(
      (await call("/receipts/list", { status: "rejected" }).expect(200)).body
        .receipts[0].id,
      dup.id,
    );
    await s.http
      .delete(`/api/groups/${group.id}/agents/${agent.id}`)
      .set(auth(s.owner.token))
      .expect(200);
    await call("/expenses/void", expArgs).expect(401);
  } finally {
    await s.db.close();
  }
});

test("equal resplitting clears item allocation but preserves conversion, and app voiding invalidates edits", async () => {
  const s = await setup();
  try {
    const { agent, group, detail } = s.groups[0],
      payer = detail.members[0].id;
    const call = (path: string, body: object) =>
      s.http
        .post("/api/v1/agent" + path)
        .set(auth(agent.key))
        .send(body);
    const draft = (
      await call("/receipts", {
        sourceId: "metadata",
        title: "Dinner",
        amountMinor: 1000,
        currency: "USD",
        paidBy: payer,
        splits: [{ memberId: payer, amountMinor: 1000 }],
        spentOn: "2026-11-10",
      }).expect(201)
    ).body;
    const conversion = {
      currency: "EUR",
      amountMinor: 900,
      rate: 1000 / 900,
      rateDate: "2026-11-10",
      source: "Manual",
    };
    const itemization = {
      items: [{ label: "Food", amountMinor: 1000, memberIds: [payer] }],
      taxMinor: 0,
      tipMinor: 0,
    };
    await s.http
      .post(`/api/groups/${group.id}/receipts/${draft.id}/review`)
      .set(auth(s.owner.token))
      .send({
        action: "approve",
        expense: {
          title: "Dinner",
          amountMinor: 1000,
          paidBy: payer,
          splits: [{ memberId: payer, amountMinor: 1000 }],
          spentOn: "2026-11-10",
          itemization,
          conversion,
        },
      })
      .expect(200);
    const get = async () =>
      (
        await s.http
          .get(`/api/v1/agent/receipts/${draft.id}`)
          .set(auth(agent.key))
          .expect(200)
      ).body.expense;
    const before = await get();
    assert.deepEqual(before.itemization, itemization);
    const changed = (
      await call("/expenses/update", {
        expenseId: before.id,
        expectedRevision: before.revision,
        userConfirmed: true,
        changes: {},
        equalSplitMemberIds: [payer],
      }).expect(200)
    ).body;
    assert.equal(changed.itemization, undefined);
    assert.deepEqual(changed.conversion, conversion);
    const base = {
      expenseId: before.id,
      expectedRevision: changed.revision,
      userConfirmed: true,
    };
    await call("/expenses/update", {
      ...base,
      changes: { amountMinor: 1500 },
      equalSplitMemberIds: [payer],
    }).expect(400);
    const cleared = (
      await call("/expenses/update", {
        ...base,
        changes: { amountMinor: 1500, conversion: null },
        equalSplitMemberIds: [payer],
      }).expect(200)
    ).body;
    assert.equal(cleared.conversion, undefined);
    await s.http
      .delete(`/api/groups/${group.id}/expenses/${before.id}`)
      .set(auth(s.owner.token))
      .expect(200);
    await call("/expenses/update", {
      ...base,
      expectedRevision: cleared.revision,
      changes: { title: "Too late" },
    }).expect(409);
    assert.equal((await get()).voided, true);
  } finally {
    await s.db.close();
  }
});

test("agent posting batches are atomic, scoped, validated and safe against app review retries", async () => {
  const s = await setup();
  try {
    const { group, agent, detail } = s.groups[0];
    const payer = detail.members[0].id;
    const participant = (
      await s.http
        .post(`/api/groups/${group.id}/members`)
        .set(auth(s.owner.token))
        .send({ name: "Dinner guest" })
        .expect(201)
    ).body.id;
    const make = async (sourceId: string) =>
      (
        await s.http
          .post("/api/v1/agent/receipts")
          .set(auth(agent.key))
          .send({
            sourceId,
            title: "Dinner",
            amountMinor: 1000,
            currency: "USD",
            spentOn: "2026-11-10",
            paidBy: payer,
            splits: [{ memberId: participant, amountMinor: 1000 }],
          })
          .expect(201)
      ).body.id;
    const ids = [await make("batch-1"), await make("batch-2")].sort();
    const post = (
      receiptIds: string[],
      userConfirmed: unknown = true,
      key = agent.key,
    ) =>
      s.http
        .post("/api/v1/agent/receipts/finalize")
        .set(auth(key))
        .send({ receiptIds, userConfirmed });
    await post(ids, false).expect(400);
    await post([]).expect(400);
    await post([ids[0], ids[0]]).expect(400);
    // A later missing ID rolls back even an earlier successful insert.
    await post([ids[0], "zz-missing"]).expect(404);
    assert.equal(
      (await s.db.query("SELECT count(*)::int n FROM expenses")).rows[0].n,
      0,
    );
    const sameGroupAgent = (
      await s.http
        .post(`/api/groups/${group.id}/agents`)
        .set(auth(s.owner.token))
        .send({ name: "Another agent" })
        .expect(201)
    ).body;
    await post(ids, true, sameGroupAgent.key).expect(404);
    await post(ids, true, s.groups[1].agent.key).expect(404);
    // Current persisted fields must still validate when the user posts.
    await s.db.query(
      "UPDATE receipts SET payload=jsonb_set(payload,'{currency}','\"EUR\"') WHERE id=$1",
      [ids[1]],
    );
    await post(ids).expect(400);
    assert.equal(
      (await s.db.query("SELECT count(*)::int n FROM expenses")).rows[0].n,
      0,
    );
    await s.db.query(
      "UPDATE receipts SET payload=jsonb_set(payload,'{currency}','\"USD\"') WHERE id=$1",
      [ids[1]],
    );
    await s.db.query(
      "UPDATE receipts SET payload=jsonb_set(payload,'{paidBy}',to_jsonb($1::text)) WHERE id=$2",
      [s.groups[1].detail.members[0].id, ids[1]],
    );
    await post(ids).expect(400);
    await s.db.query(
      "UPDATE receipts SET payload=jsonb_set(payload,'{paidBy}',to_jsonb($1::text)) WHERE id=$2",
      [payer, ids[1]],
    );
    await s.http
      .post(`/api/groups/${group.id}/receipts/${ids[1]}/review`)
      .set(auth(s.owner.token))
      .send({ action: "reject" })
      .expect(200);
    await post(ids).expect(409);
    assert.equal(
      (await s.db.query("SELECT count(*)::int n FROM expenses")).rows[0].n,
      0,
    );
    const fresh = await make("batch-3");
    // Concurrent agent batches and a person approving share the receipt lock.
    const posted = await Promise.all([
      post([ids[0], fresh]).expect(200),
      post([fresh, ids[0]]).expect(200),
      s.http
        .post(`/api/groups/${group.id}/receipts/${ids[0]}/review`)
        .set(auth(s.owner.token))
        .send({ action: "approve" })
        .expect(200),
    ]);
    assert.equal(
      posted[0].body.receipts[0].expenseId,
      posted[1].body.receipts[1].expenseId,
    );
    const view = (
      await s.http
        .get(`/api/groups/${group.id}`)
        .set(auth(s.owner.token))
        .expect(200)
    ).body;
    assert.equal(view.expenses.length, 2);
    assert.equal(view.balances[payer], 2000);
    assert.equal(view.balances[participant], -2000);
    await s.http
      .delete(`/api/groups/${group.id}/agents/${agent.id}`)
      .set(auth(s.owner.token))
      .expect(200);
    await post([fresh]).expect(401);
  } finally {
    await s.db.close();
  }
});

test("draft discovery paginates only this agent's pending receipts", async () => {
  const s = await setup();
  try {
    const { agent, group } = s.groups[0];
    await s.db.query(
      "INSERT INTO receipts(id,group_id,agent_id,source_id,payload) SELECT 'page-'||lpad(n::text,3,'0'),$1,$2,n::text,'{}'::jsonb FROM generate_series(1,101) n",
      [group.id, agent.id],
    );
    const list = (afterId?: string, key = agent.key) =>
      s.http
        .post("/api/v1/agent/receipts/drafts")
        .set(auth(key))
        .send(afterId ? { afterId } : {});
    const first = (await list().expect(200)).body;
    assert.equal(first.receipts.length, 100);
    assert.equal(first.nextAfterId, "page-100");
    const last = (await list(first.nextAfterId).expect(200)).body;
    assert.equal(last.receipts.length, 1);
    assert.equal(last.nextAfterId, null);
    assert.deepEqual(
      (await list(undefined, s.groups[1].agent.key).expect(200)).body.receipts,
      [],
    );
    await s.db.query(
      "UPDATE receipts SET status='rejected' WHERE id='page-101'",
    );
    assert.deepEqual(
      (await list(first.nextAfterId).expect(200)).body.receipts,
      [],
    );
  } finally {
    await s.db.close();
  }
});

test("production Vercel rewrite preserves authenticated MCP handshake", async () => {
  const s = await setup();
  const config = JSON.parse(await readFile("vercel.json", "utf8"));
  const routes = convertRewrites(config.rewrites) as {
    src: string;
    dest: string;
  }[];
  const server = createServer((req, res) => {
    const original = new URL(req.url!, "http://localhost");
    const route = routes.find((r) =>
      new RegExp(r.src).test(original.pathname),
    )!;
    const matches = new RegExp(route.src).exec(original.pathname)!;
    const destination = new URL(
      route.dest.replace(/\$(\d+)/g, (_, n) => matches[Number(n)] || ""),
      original,
    );
    // Vercel compiles unused path captures into the destination's query and its
    // Node helper preserves that query object while Express sees the original URL.
    const query = Object.fromEntries(original.searchParams);
    for (const [key, value] of destination.searchParams)
      if (!(key in query)) query[key] = value;
    Object.defineProperty(req, "query", { configurable: true, value: query });
    s.app(req as any, res as any);
  });
  try {
    const http = request(server),
      key = s.groups[0].agent.key;
    const post = (body: object, path = "/api/mcp") =>
      http
        .post(path)
        .set(auth(key))
        .set("Accept", "application/json, text/event-stream")
        .send(body);
    const initialized = await post(init);
    assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
    assert.equal(initialized.body.result.serverInfo.name, "fairshare-receipts");
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }).expect(
      202,
    );
    const discovered = await post(rpc("tools/list")).expect(200);
    assert.equal(discovered.body.result.tools.length, 11);
    await http.get("/api/mcp").set(auth(key)).expect(405);
    await http.delete("/api/mcp").set(auth(key)).expect(405);
    for (const query of ["token=not-a-credential", "path=mcp", "unexpected=1"])
      await post(init, "/api/mcp?" + query).expect(400);
    await http.post("/api/mcp").send(init).expect(401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await s.db.close();
  }
});

test("chat-app agents hand the user a one-time link to attach a receipt photo", async () => {
  const s = await setup();
  try {
    const { agent, detail } = s.groups[0];
    const other = s.groups[1].agent;
    const payer = detail.members[0].id;
    const png =
      "data:image/png;base64," +
      Buffer.from("89504e470d0a1a0a" + "00".repeat(32), "hex").toString(
        "base64",
      );
    const receipt = (body: object) => ({
      title: "Groceries",
      amountMinor: 1250,
      currency: "USD",
      paidBy: payer,
      splits: [{ memberId: payer, amountMinor: 1250 }],
      category: "Other",
      spentOn: "2026-11-28",
      ...body,
    });
    const saved = (
      await s.http
        .post("/api/v1/agent/receipts")
        .set(auth(agent.key))
        .send(receipt({ sourceId: "photo-later" }))
        .expect(201)
    ).body;
    const tool = async (key: string, args: object) =>
      (
        await s
          .post(
            key,
            rpc("tools/call", {
              name: "create_receipt_upload_link",
              arguments: args,
            }),
          )
          .expect(200)
      ).body.result;
    const created = await tool(agent.key, { receiptId: saved.id });
    assert.notEqual(created.isError, true);
    const link = JSON.parse(created.content[0].text);
    assert.match(
      link.uploadUrl,
      /^https:\/\/[^#]+\/#upload=up_[A-Za-z0-9_-]{43}$/,
    );
    assert.ok(Date.parse(link.expiresAt) > Date.now());
    const uploadToken = link.uploadUrl.split("#upload=")[1];

    // Another agent cannot mint a link for this receipt.
    const foreign = await tool(other.key, { receiptId: saved.id });
    assert.equal(foreign.isError, true);
    assert.equal(JSON.parse(foreign.content[0].text).status, 404);

    const preview = (
      await s.http
        .post("/api/receipt-uploads/preview")
        .send({ uploadToken })
        .expect(200)
    ).body;
    assert.equal(preview.title, "Groceries");
    assert.equal(preview.amountMinor, 1250);
    assert.equal(preview.groupName, "First private group");

    await s.http
      .post("/api/receipt-uploads/submit")
      .send({ uploadToken, imageData: "data:text/plain;base64,aGk=" })
      .expect(400);
    await s.http
      .post("/api/receipt-uploads/submit")
      .send({ uploadToken: "up_" + "A".repeat(43), imageData: png })
      .expect(404);
    await s.http
      .post("/api/receipt-uploads/submit")
      .send({ uploadToken, imageData: png })
      .expect(200);

    const status = (
      await s.http
        .get("/api/v1/agent/receipts/" + saved.id)
        .set(auth(agent.key))
        .expect(200)
    ).body;
    assert.equal(status.has_image, true);

    // One-time: the link is spent and the receipt now has its photo.
    await s.http
      .post("/api/receipt-uploads/preview")
      .send({ uploadToken })
      .expect(404);
    await s.http
      .post("/api/receipt-uploads/submit")
      .send({ uploadToken, imageData: png })
      .expect(404);
    const again = await tool(agent.key, { receiptId: saved.id });
    assert.equal(JSON.parse(again.content[0].text).status, 409);

    // Retrying the original submit without imageData is still a safe replay.
    const replay = (
      await s.http
        .post("/api/v1/agent/receipts")
        .set(auth(agent.key))
        .send(receipt({ sourceId: "photo-later" }))
        .expect(200)
    ).body;
    assert.equal(replay.replayed, true);

    // Links expire after an hour.
    const second = (
      await s.http
        .post("/api/v1/agent/receipts")
        .set(auth(agent.key))
        .send(receipt({ sourceId: "expires" }))
        .expect(201)
    ).body;
    const late = (
      await s.http
        .post("/api/v1/agent/receipts/upload-link")
        .set(auth(agent.key))
        .send({ receiptId: second.id })
        .expect(201)
    ).body.uploadUrl.split("#upload=")[1];
    await s.db.query(
      "UPDATE receipt_upload_links SET expires_at=now()-interval '1 minute' WHERE receipt_id=$1",
      [second.id],
    );
    await s.http
      .post("/api/receipt-uploads/submit")
      .send({ uploadToken: late, imageData: png })
      .expect(404);
  } finally {
    await s.db.close();
  }
});
