import React, { useEffect, useState } from "react";
import { Image, Platform, ScrollView, Text, View } from "react-native";
import { api } from "./api";
import { Button, C, Card, Tag } from "./components";
import { serif } from "./design";
import { money } from "../shared/domain";

const MAX_BYTES = 1024 * 1024;

/** The upload token from a `#upload=` link, or "" when this isn't one. */
export function receiptUploadToken() {
  if (Platform.OS !== "web") return "";
  return new URLSearchParams(window.location.hash.slice(1)).get("upload") || "";
}

function pickPhoto(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = () => resolve(input.files?.[0] || null);
    input.click();
  });
}

/** Phone photos are several MB; shrink to a JPEG under the 1 MB limit. */
async function compress(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new window.Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error("That file isn't a photo we can read."));
      el.src = url;
    });
    for (const side of [2000, 1600, 1200, 900]) {
      const scale = Math.min(1, side / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas
        .getContext("2d")!
        .drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.85, 0.7, 0.55]) {
        const data = canvas.toDataURL("image/jpeg", quality);
        const bytes = Math.floor(
          ((data.length - data.indexOf(",") - 1) * 3) / 4,
        );
        if (bytes <= MAX_BYTES) return data;
      }
    }
    throw new Error("That photo is too large. Try a closer, simpler shot.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ReceiptUpload({ uploadToken }: { uploadToken: string }) {
  const [receipt, setReceipt] = useState<any>(null),
    [image, setImage] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [done, setDone] = useState(false);
  useEffect(() => {
    let active = true;
    api("/receipt-uploads/preview", "POST", { uploadToken })
      .then((r) => active && setReceipt(r))
      .catch((e) => active && setError((e as Error).message));
    return () => {
      active = false;
    };
  }, [uploadToken]);
  async function choose() {
    setError("");
    const file = await pickPhoto();
    if (!file) return;
    setBusy(true);
    try {
      setImage(await compress(file));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function upload() {
    setBusy(true);
    setError("");
    try {
      await api("/receipt-uploads/submit", "POST", {
        uploadToken,
        imageData: image,
      });
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const muted = { color: C.muted, lineHeight: 23 };
  return (
    <ScrollView
      style={{ backgroundColor: C.bg }}
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: "center",
        padding: 24,
      }}
    >
      <Card
        style={{ width: "100%", maxWidth: 520, alignSelf: "center", gap: 18 }}
      >
        <Tag text="FAIRSHARE RECEIPT PHOTO" />
        <Text style={{ fontFamily: serif, fontSize: 30, color: C.ink }}>
          {done ? "Photo added" : "Add the receipt photo"}
        </Text>
        {Platform.OS !== "web" ? (
          <Text style={muted}>
            Open this link in your web browser to add the photo.
          </Text>
        ) : done ? (
          <Text style={muted}>
            It's saved with the receipt in {receipt?.groupName}. You can close
            this tab and go back to your assistant.
          </Text>
        ) : receipt ? (
          <>
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 17, fontWeight: "600", color: C.ink }}>
                {receipt.title}
              </Text>
              <Text style={muted}>
                {money(receipt.amountMinor, receipt.currency)} ·{" "}
                {receipt.groupName}
              </Text>
            </View>
            {image ? (
              <Image
                source={{ uri: image }}
                accessibilityLabel="Selected receipt photo"
                resizeMode="contain"
                style={{ width: "100%", height: 320, backgroundColor: C.pale }}
              />
            ) : (
              <Text style={muted}>
                Take a photo of the receipt or choose one from your phone. This
                link works once.
              </Text>
            )}
            {image ? (
              <View style={{ gap: 10 }}>
                <Button
                  label={busy ? "Uploading…" : "Upload photo"}
                  disabled={busy}
                  onPress={() => void upload()}
                />
                <Button
                  secondary
                  label="Choose a different photo"
                  disabled={busy}
                  onPress={() => void choose()}
                />
              </View>
            ) : (
              <Button
                label={busy ? "Preparing…" : "Take or choose a photo"}
                disabled={busy}
                onPress={() => void choose()}
              />
            )}
          </>
        ) : (
          !error && <Text style={muted}>Loading…</Text>
        )}
        {!!error && (
          <Text
            accessibilityRole="alert"
            style={{ color: C.red, lineHeight: 23 }}
          >
            {error}
          </Text>
        )}
      </Card>
    </ScrollView>
  );
}
