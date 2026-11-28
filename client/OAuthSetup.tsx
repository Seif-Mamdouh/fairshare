import React, { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import * as Linking from "expo-linking";
import { appOrigin, copyText } from "./invitations";
import { Button, C } from "./components";
import { mono } from "./design";
import {
  chatgptConnectorsPage,
  claudeConnectorLink,
  hostedMcpUrl,
} from "../shared/onboarding";
const link = {
  fontSize: 14,
  fontWeight: "600" as const,
  color: C.ink,
  textDecorationLine: "underline" as const,
};
const muted = { color: C.muted, lineHeight: 23 };
const heading = { fontSize: 15, fontWeight: "600" as const, color: C.ink };

function openInNewTab(url: string) {
  if (Platform.OS === "web") window.open(url, "_blank", "noopener,noreferrer");
  else void Linking.openURL(url);
}

export function OAuthSetup({ onManual }: { onManual?: () => void }) {
  const [message, setMessage] = useState("");
  const origin = appOrigin();
  const endpoint = hostedMcpUrl(origin);

  // Start the copy before opening the tab so the browser still counts it as
  // part of the same click.
  async function copyThenOpen(url: string | null, done: string) {
    const copying = copyText(endpoint);
    if (url) openInNewTab(url);
    try {
      await copying;
      setMessage(done);
    } catch (e) {
      setMessage(url ? done : (e as Error).message);
    }
  }

  return (
    <View style={{ gap: 22 }}>
      <Text style={muted}>
        Pick the AI app you use. We open it with Fairshare ready to add. When it
        asks you to sign in, Fairshare opens so you can pick this group and
        approve. Nothing to install and no commands.
      </Text>

      <View style={{ gap: 10 }}>
        <Text style={heading}>Claude</Text>
        <Button
          label="Connect to Claude"
          accessibilityLabel="Connect to Claude: opens Claude's connector settings with Fairshare filled in"
          onPress={() =>
            void copyThenOpen(
              claudeConnectorLink(origin),
              "Claude opened in a new tab with Fairshare filled in.",
            )
          }
        />
        <Text style={muted}>
          Claude opens with Fairshare already filled in. Click Add, then
          Connect, and approve on the Fairshare screen.
        </Text>
      </View>

      <View style={{ gap: 10 }}>
        <Text style={heading}>ChatGPT</Text>
        <Button
          label="Connect to ChatGPT"
          accessibilityLabel="Connect to ChatGPT: copies the Fairshare address and opens ChatGPT's plugin settings"
          onPress={() =>
            void copyThenOpen(
              chatgptConnectorsPage,
              "Fairshare address copied. ChatGPT opened in a new tab.",
            )
          }
        />
        <Text style={muted}>
          We copy the Fairshare address for you. In ChatGPT, press +, choose Add
          custom MCP server, paste the address, pick OAuth and create it. This
          works in ChatGPT on the web, and some plans or work accounts need an
          admin to allow it.
        </Text>
      </View>

      <View style={{ gap: 8 }}>
        <Text style={heading}>Another app</Text>
        <Text style={muted}>
          Add this address as a custom connector in its settings.
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            borderWidth: 1,
            borderColor: C.rule,
            paddingLeft: 14,
            paddingRight: 8,
            paddingVertical: 8,
          }}
        >
          <Text
            selectable
            numberOfLines={1}
            style={{ flex: 1, fontFamily: mono, fontSize: 14, color: C.ink }}
          >
            {endpoint}
          </Text>
          <Button
            quiet
            label="Copy"
            accessibilityLabel="Copy Fairshare connector address"
            onPress={() => void copyThenOpen(null, "Address copied.")}
          />
        </View>
      </View>

      {!!message && (
        <Text accessibilityLiveRegion="polite" style={{ color: C.green }}>
          {message}
        </Text>
      )}

      <Text style={muted}>
        Your assistant can read this group’s member names and draft expenses.
        Nothing posts until you tell it to, and you can revoke access here at
        any time.
      </Text>

      {onManual && (
        <View
          style={{
            borderTopWidth: 1,
            borderColor: C.rule,
            paddingTop: 14,
            gap: 6,
          }}
        >
          <Text style={{ fontSize: 13, color: C.muted }}>For developers</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="For developers: create an API key"
            onPress={onManual}
            style={{ alignSelf: "flex-start" }}
          >
            <Text style={link}>Use an API key instead</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
