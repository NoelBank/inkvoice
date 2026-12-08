import { useEffect } from "react";
import { create } from "zustand";
import { api } from "@/api/client";
import { useSettingsStore } from "@/stores/settings.store";

const FALLBACK_NAME = "Invoice";

interface BrandState {
  name: string;
  logo: string;
  loaded: boolean;
  fetchBrand: () => Promise<void>;
}

export const useBrandStore = create<BrandState>((set, get) => ({
  name: FALLBACK_NAME,
  logo: "",
  loaded: false,

  fetchBrand: async () => {
    if (get().loaded) return;
    try {
      const res = await api.getPublicConfig();
      set({
        name: res.data.brand_name || FALLBACK_NAME,
        logo: res.data.brand_logo || "",
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },
}));

export function brandInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
  if (words.length === 0) return "I";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/** Signed-in pages see settings edits right away; public pages fall back to the public config. */
export function useBrand(): { name: string; logo: string; loaded: boolean } {
  const settingsName = useSettingsStore((s) => s.settings.company_name);
  const settingsLogo = useSettingsStore((s) => s.settings.company_logo);
  const name = useBrandStore((s) => s.name);
  const logo = useBrandStore((s) => s.logo);
  const loaded = useBrandStore((s) => s.loaded);
  const fetchBrand = useBrandStore((s) => s.fetchBrand);

  useEffect(() => {
    void fetchBrand();
  }, [fetchBrand]);

  return {
    name: settingsName || name,
    logo: settingsName !== undefined ? settingsLogo || "" : logo,
    loaded,
  };
}
