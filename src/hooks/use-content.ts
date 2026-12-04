"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { getCached, setCached, invalidateCache } from "@/lib/cache/client-cache";
import type { ContentItem } from "@/types";

interface ContentQueryParams {
  status?: string;
  type?: string;
  platform?: string;
}

function toCamelCase(item: any): ContentItem {
  return {
    id: item.id,
    title: item.title,
    type: item.type,
    platform: item.platform,
    status: item.status,
    date: item.scheduled_date || item.created_at || "",
    author: item.author || "",
    created_at: item.created_at,
    scheduled_date: item.scheduled_date,
    updated_at: item.updated_at,
  };
}

export function useContent(params: ContentQueryParams = {}) {
  const searchParams = new URLSearchParams();
  if (params.status && params.status !== "all") searchParams.set("status", params.status);
  if (params.type && params.type !== "all") searchParams.set("type", params.type);
  if (params.platform && params.platform !== "all") searchParams.set("platform", params.platform);
  const qs = searchParams.toString();
  const url = `/api/content${qs ? `?${qs}` : ""}`;
  const cacheKey = `content:${url}`;
  const cached = getCached<{ content: ContentItem[]; total: number }>(cacheKey);

  const [content, setContent] = useState<ContentItem[]>(cached?.content ?? []);
  const [total, setTotal] = useState(cached?.total ?? 0);
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchContent = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const hit = getCached<{ content: ContentItem[]; total: number }>(cacheKey);
    if (hit) {
      setContent(hit.content);
      setTotal(hit.total);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to fetch content");
      const list = (json.content || []).map(toCamelCase);
      const t = json.total ?? 0;
      setCached(cacheKey, { content: list, total: t }, 45_000);
      setContent(list);
      setTotal(t);
    } catch (err: any) {
      if (err.name !== "AbortError") setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [url, cacheKey]);

  useEffect(() => { fetchContent(); return () => abortRef.current?.abort(); }, [fetchContent]);

  return { content, total, loading, error, refetch: fetchContent };
}

export function useContentMutations() {
  const [loading, setLoading] = useState(false);

  const createContent = async (data: Partial<ContentItem>) => {
    setLoading(true);
    const res = await fetch("/api/content", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    const result = await res.json();
    setLoading(false);
    if (!res.ok) throw new Error(result.error || "Failed to create content");
    invalidateCache("content:");
    return toCamelCase(result);
  };

  const updateContent = async (id: string, updates: Partial<ContentItem>) => {
    setLoading(true);
    const res = await fetch(`/api/content/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    });
    const result = await res.json();
    setLoading(false);
    if (!res.ok) throw new Error(result.error || "Failed to update content");
    invalidateCache("content:");
    return toCamelCase(result);
  };

  const deleteContent = async (id: string) => {
    setLoading(true);
    const res = await fetch(`/api/content/${id}`, { method: "DELETE" });
    setLoading(false);
    if (!res.ok) throw new Error("Failed to delete content");
    invalidateCache("content:");
    return true;
  };

  const generateContent = async (data: { provider: string; content_type: string; topic?: string }) => {
    setLoading(true);
    try {
      const res = await fetch("/api/ai/social/content", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || "Failed to generate content");
      invalidateCache("content:");
      return result;
    } finally {
      setLoading(false);
    }
  };

  return { createContent, updateContent, deleteContent, generateContent, loading };
}
