"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { apiRequest, errorMessage } from "@/lib/api";

type AIFeature = "ASR" | "TTS" | "TEXT" | "TRANSLATION";
type LanguageStatus = "EVALUATION" | "PILOT" | "ENABLED" | "DISABLED";

type LanguageConfig = {
  code: string;
  native_name: string;
  english_name: string;
  status: LanguageStatus;
  enabled_features: AIFeature[];
  quality_gate_notes: string;
};

type ProviderConfig = {
  id: number;
  adapter: string;
  display_name: string;
  enabled: boolean;
  base_url: string;
  model_name: string;
  credential_env: string;
  credential_configured: boolean;
  capabilities: unknown;
  data_retention_policy: string;
};

type RouteConfig = {
  id: number;
  language_code: string;
  feature: AIFeature;
  provider_id: number;
  provider_name: string;
  priority: number;
  enabled: boolean;
  voice_id: string;
};

type AIAdminConfig = {
  configuration: {
    assistant_enabled: boolean;
    default_language_code: string;
    langa_commercial_approved: boolean;
  };
  languages: LanguageConfig[];
  providers: ProviderConfig[];
  routes: RouteConfig[];
};

const features: AIFeature[] = ["TEXT", "ASR", "TTS", "TRANSLATION"];
const languageStatuses: LanguageStatus[] = ["EVALUATION", "PILOT", "ENABLED", "DISABLED"];

function Toggle({ checked, onChange, label, disabled = false }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 text-xs">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

export default function AIAssistantConfigPage() {
  const [config, setConfig] = useState<AIAdminConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmLangaTerms, setConfirmLangaTerms] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    apiRequest<AIAdminConfig>("ai/admin/configuration/")
      .then((result) => { if (active) setConfig(result); })
      .catch((reason: unknown) => { if (active) setError(errorMessage(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  function updateLanguage(code: string, update: Partial<LanguageConfig>) {
    setConfig((current) => current && ({
      ...current,
      languages: current.languages.map((language) => language.code === code ? { ...language, ...update } : language),
    }));
  }

  function updateProvider(id: number, update: Partial<ProviderConfig>) {
    setConfig((current) => current && ({
      ...current,
      providers: current.providers.map((provider) => provider.id === id ? { ...provider, ...update } : provider),
    }));
  }

  function updateRoute(id: number, update: Partial<RouteConfig>) {
    setConfig((current) => current && ({
      ...current,
      routes: current.routes.map((route) => route.id === id ? { ...route, ...update } : route),
    }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await apiRequest<AIAdminConfig>("ai/admin/configuration/", {
        method: "PATCH",
        body: {
          assistant_enabled: config.configuration.assistant_enabled,
          default_language_code: config.configuration.default_language_code,
          langa_commercial_approved: config.configuration.langa_commercial_approved,
          confirm_langa_terms: confirmLangaTerms,
          languages: config.languages,
          providers: config.providers,
          routes: config.routes,
        },
      });
      setConfig(saved);
      setConfirmLangaTerms(false);
      setNotice("AI assistant configuration saved.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p role="status" className="text-sm text-[var(--muted)]">Loading AI assistant settings…</p>;
  if (!config) return <section className="surface-panel p-5"><h1 className="text-lg font-semibold">AI assistant settings</h1><p role="alert" className="mt-3 text-sm text-[#964d3e]">{error || "Could not load configuration."}</p></section>;

  return (
    <form onSubmit={(event) => void save(event)} className="space-y-6">
      <header>
        <div className="eyebrow">Administration / AI assistant</div>
        <h1 className="mt-2 text-[27px] font-semibold tracking-[-0.02em] text-[var(--ink)]">AI assistant configuration</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-[var(--muted)]">
          Manage approved language availability and provider routes. Provider keys stay on the VPS and are never returned by this page.
        </p>
      </header>

      {error && <p role="alert" className="rounded-lg border border-[#efc9c0] bg-[#fff6f3] px-4 py-3 text-sm text-[#964d3e]">{error}</p>}
      {notice && <p role="status" className="rounded-lg border border-[#c9dfcb] bg-[#f3faf3] px-4 py-3 text-sm text-[var(--forest)]">{notice}</p>}

      <section className="surface-panel space-y-4 p-5">
        <div><div className="eyebrow">Global controls</div><h2 className="mt-1 text-sm font-semibold">Assistant availability</h2></div>
        <Toggle
          checked={config.configuration.assistant_enabled}
          label="Enable AI assistant features"
          onChange={(assistant_enabled) => setConfig((current) => current && ({
            ...current,
            configuration: { ...current.configuration, assistant_enabled },
          }))}
        />
        <label className="field-label max-w-sm">Default language
          <select
            className="field-control"
            value={config.configuration.default_language_code}
            onChange={(event) => setConfig((current) => current && ({
              ...current,
              configuration: { ...current.configuration, default_language_code: event.target.value },
            }))}
          >
            <option value="">Use server default</option>
            {config.languages.map((language) => <option key={language.code} value={language.code}>{language.native_name} · {language.english_name} ({language.code})</option>)}
          </select>
        </label>
        <div className="rounded-lg border border-[#edcf9e] bg-[#fff8e8] p-3">
          <Toggle
            checked={config.configuration.langa_commercial_approved}
            label="Langa / N-ATLaS commercial and data-use terms have been approved"
            onChange={(langa_commercial_approved) => {
              setConfirmLangaTerms(false);
              setConfig((current) => current && ({
                ...current,
                configuration: { ...current.configuration, langa_commercial_approved },
              }));
            }}
          />
          {config.configuration.langa_commercial_approved && <label className="mt-3 flex items-start gap-2 text-xs leading-5 text-[#7d5b20]">
            <input type="checkbox" checked={confirmLangaTerms} onChange={(event) => setConfirmLangaTerms(event.target.checked)} />
            <span>I confirm that the organization reviewed and approved Langa/N-ATLaS commercial and data-use terms.</span>
          </label>}
        </div>
      </section>

      <section className="space-y-3">
        <div><div className="eyebrow">Provider catalogue</div><h2 className="mt-1 text-sm font-semibold">Providers and credentials</h2></div>
        {config.providers.map((provider) => <article key={provider.id} className="surface-panel space-y-4 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div><h3 className="text-sm font-semibold">{provider.display_name}</h3><div className="mono mt-1 text-[10px] text-[var(--muted)]">{provider.adapter}</div></div>
            <span className={`status-pill ${provider.credential_configured ? "status-good" : "status-wait"}`}>
              {provider.credential_configured ? "CREDENTIAL CONFIGURED" : "CREDENTIAL MISSING"}
            </span>
          </div>
          <Toggle checked={provider.enabled} label="Provider enabled" onChange={(enabled) => updateProvider(provider.id, { enabled })} />
          <p className="text-[10px] text-[var(--muted)]">Secret variable: <code>{provider.credential_env || "Not configured"}</code>. Its value is never shown or edited here.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="field-label">Provider base URL
              <input className="field-control" type="url" value={provider.base_url} onChange={(event) => updateProvider(provider.id, { base_url: event.target.value })} />
            </label>
            <label className="field-label">Model
              <input className="field-control" value={provider.model_name} onChange={(event) => updateProvider(provider.id, { model_name: event.target.value })} />
            </label>
            <label className="field-label sm:col-span-2">Data retention / review notes
              <textarea className="field-control min-h-20 py-2" value={provider.data_retention_policy} onChange={(event) => updateProvider(provider.id, { data_retention_policy: event.target.value })} />
            </label>
          </div>
          <p className="text-[10px] leading-5 text-[var(--muted)]">Capabilities: {JSON.stringify(provider.capabilities)}</p>
        </article>)}
      </section>

      <section className="space-y-3">
        <div><div className="eyebrow">Language catalogue</div><h2 className="mt-1 text-sm font-semibold">Release and feature gates</h2></div>
        {config.languages.map((language) => <article key={language.code} className="surface-panel space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div><h3 className="text-sm font-semibold">{language.native_name} · {language.english_name}</h3><div className="mono mt-1 text-[10px] text-[var(--muted)]">{language.code}</div></div>
            <label className="field-label">Release status
              <select className="field-control" value={language.status} onChange={(event) => updateLanguage(language.code, { status: event.target.value as LanguageStatus })}>
                {languageStatuses.map((status) => <option key={status} value={status}>{status}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap gap-4">
            {features.map((feature) => <Toggle
              key={feature}
              checked={language.enabled_features.includes(feature)}
              label={feature}
              onChange={(enabled) => updateLanguage(language.code, {
                enabled_features: enabled
                  ? [...new Set([...language.enabled_features, feature])]
                  : language.enabled_features.filter((value) => value !== feature),
              })}
            />)}
          </div>
          <label className="field-label">Quality gate notes
            <textarea className="field-control min-h-20 py-2" value={language.quality_gate_notes} onChange={(event) => updateLanguage(language.code, { quality_gate_notes: event.target.value })} />
          </label>
        </article>)}
      </section>

      <section className="space-y-3">
        <div><div className="eyebrow">Provider routes</div><h2 className="mt-1 text-sm font-semibold">Per-language capabilities</h2></div>
        {config.routes.map((route) => <article key={route.id} className="surface-panel grid gap-3 p-5 sm:grid-cols-[minmax(0,1fr)_auto_110px_160px] sm:items-end">
          <div><h3 className="text-xs font-semibold">{route.language_code} · {route.feature}</h3><p className="mt-1 text-[10px] text-[var(--muted)]">{route.provider_name}</p></div>
          <Toggle checked={route.enabled} label="Route enabled" onChange={(enabled) => updateRoute(route.id, { enabled })} />
          <label className="field-label">Priority
            <input className="field-control" type="number" min={1} max={255} value={route.priority} onChange={(event) => updateRoute(route.id, { priority: Number(event.target.value) })} />
          </label>
          <label className="field-label">Voice ID
            <input className="field-control" value={route.voice_id} onChange={(event) => updateRoute(route.id, { voice_id: event.target.value })} />
          </label>
        </article>)}
      </section>

      <footer className="sticky bottom-4 flex justify-end">
        <button className="primary-button min-h-10 shadow-lg" disabled={saving}>
          {saving ? "Saving configuration…" : "Save AI configuration"}
        </button>
      </footer>
    </form>
  );
}
