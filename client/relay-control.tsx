// Fork: relay pause / resume button in the board header (FORK.md, design §4.1).
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { relaySetPausedRpc, relayStatusRpc, type RelayStatus } from "../shared/relay-contract";

const QUERY_KEY = ["tasks", "relayStatus"] as const;

function agentsText(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "агент" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "агента" : "агентов";
  return `${count} ${word}`;
}

function dotColor(theme: PluginTheme, status: RelayStatus): string {
  if (status.state === "running") return theme.colors.statusSuccess;
  if (status.state === "paused" || status.state === "no-quota") return theme.colors.statusWarning;
  if (status.state === "error") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

export function RelayControl({ theme, compact }: { theme: PluginTheme; compact: boolean }) {
  const getStatus = useRpc(relayStatusRpc);
  const setPaused = useRpc(relaySetPausedRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: () => getStatus({}), refetchInterval: 5000 });
  const status = query.data;
  if (!status || status.state === "off") return null;

  const toggle = async () => {
    setBusy(true);
    try {
      const next = await setPaused({ paused: !status.paused });
      queryClient.setQueryData(QUERY_KEY, next);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const title = status.detail ? `${status.label} — ${status.detail}` : status.label;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View
        accessibilityLabel={`Эстафета: ${title}, работает ${agentsText(status.working)}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: dotColor(theme, status) }} />
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {compact ? status.label : `Эстафета: ${status.label}`}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>· {agentsText(status.working)}</Text>
      </View>
      {status.state !== "error" ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void toggle()}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: status.paused ? theme.colors.accent : theme.colors.surface0,
            opacity: busy ? 0.6 : 1,
          }}
        >
          <Text
            style={{
              color: status.paused ? theme.colors.accentForeground : theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {status.paused ? "Продолжить" : "Пауза"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
