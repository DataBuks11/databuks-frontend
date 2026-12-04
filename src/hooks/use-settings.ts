"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { getCached, setCached, invalidateCache } from "@/lib/cache/client-cache";

interface WorkspaceSettings {
  business_name: string | null;
  brand_voice: string | null;
  target_audience: string | null;
  notifications: {
    emailAlerts: boolean;
    pushNotifications: boolean;
    leadNotifications: boolean;
    contentNotifications: boolean;
    weeklyReport: boolean;
  } | null;
  updated_at: string | null;
}

const SETTINGS_CACHE_KEY = "workspace:settings";

export function useSettings() {
  const cached = getCached<WorkspaceSettings>(SETTINGS_CACHE_KEY);
  const [settings, setSettings] = useState<WorkspaceSettings | null>(cached);
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchSettings = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const hit = getCached<WorkspaceSettings>(SETTINGS_CACHE_KEY);
    if (hit) {
      setSettings(hit);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await fetch("/api/settings", { signal: controller.signal });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to fetch settings");
      setCached(SETTINGS_CACHE_KEY, json, 120_000);
      setSettings(json);
    } catch (err: any) {
      if (err.name !== "AbortError") setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSettings();
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchSettings]);

  return { settings, loading, error, refetch: fetchSettings };
}

export function useSettingsMutations() {
  const [loading, setLoading] = useState(false);

  const updateSettings = async (updates: Partial<WorkspaceSettings>) => {
    setLoading(true);
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    });
    const data = await res.json();
    setLoading(false);
    if (!res.ok) throw new Error(data.error || "Failed to update settings");
    setCached(SETTINGS_CACHE_KEY, data as WorkspaceSettings, 120_000);
    invalidateCache("dashboard:");
    return data as WorkspaceSettings;
  };

  return { updateSettings, loading };
}
