import React from "react";
import { Text } from "react-native";
import { C } from "./components";
import { serif } from "./design";

export function AuthHeading({
  title,
  intro,
}: {
  title: string;
  intro: string;
}) {
  return (
    <>
      <Text
        accessibilityRole="header"
        style={{
          fontFamily: serif,
          color: C.ink,
          fontSize: 32,
          fontWeight: "400",
          letterSpacing: -0.8,
        }}
      >
        {title}
      </Text>
      <Text style={{ color: C.muted, lineHeight: 22 }}>{intro}</Text>
    </>
  );
}

export function AuthFeedback({
  error,
  notice,
}: {
  error: string;
  notice: string;
}) {
  return (
    <>
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: C.red }}>
          {error}
        </Text>
      )}
      {!!notice && (
        <Text accessibilityLiveRegion="polite" style={{ color: C.green }}>
          {notice}
        </Text>
      )}
    </>
  );
}
