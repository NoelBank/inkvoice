import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { type ApiTokenSummary, api } from "@/api/client";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/i18n";
import { formatApiError } from "@/lib/format-api-error";

export function ApiKeysCard() {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<ApiTokenSummary[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [newToken, setNewToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<ApiTokenSummary | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.listApiTokens();
      setKeys(res.data);
    } catch (err) {
      toast.error(formatApiError(err, t));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    try {
      const res = await api.createApiToken(name.trim());
      setNewToken(res.data.token);
      setCopied(false);
      setName("");
      await load();
    } catch (err) {
      toast.error(formatApiError(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!revoking) return;
    try {
      await api.revokeApiToken(revoking.id);
      toast.success(t("settings.api_keys_revoked"));
      setRevoking(null);
      await load();
    } catch (err) {
      toast.error(formatApiError(err, t));
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(newToken);
      setCopied(true);
    } catch {}
  }

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-sm">{t("settings.api_keys_title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">{t("settings.api_keys_description")}</p>

        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void create();
          }}
        >
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("settings.api_keys_name_placeholder")}
            maxLength={80}
          />
          <Button type="submit" disabled={busy || !name.trim()}>
            <Plus className="h-4 w-4 mr-2" />
            {t("settings.api_keys_create")}
          </Button>
        </form>

        {newToken && (
          <div className="rounded-lg border border-primary/40 bg-primary/5 p-3 space-y-2">
            <p className="text-sm font-medium">{t("settings.api_keys_created_once")}</p>
            <div className="flex gap-2">
              <code className="flex-1 truncate rounded bg-background px-2 py-1.5 font-mono text-xs">
                {newToken}
              </code>
              <Button type="button" variant="outline" size="sm" onClick={copy}>
                {copied ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />}
                {copied ? t("settings.api_keys_copied") : t("settings.api_keys_copy")}
              </Button>
            </div>
          </div>
        )}

        {keys.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("settings.api_keys_empty")}</p>
        ) : (
          <ul className="divide-y rounded-lg border">
            {keys.map((k) => (
              <li key={k.id} className="flex items-center gap-3 px-3 py-2">
                <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{k.name}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-mono">{k.token_prefix}…</span>{" "}
                    {k.last_used_at
                      ? t("settings.api_keys_last_used", {
                          date: new Date(`${k.last_used_at.replace(" ", "T")}Z`).toLocaleString(),
                        })
                      : t("settings.api_keys_never_used")}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setRevoking(k)}
                  aria-label={t("settings.api_keys_revoke")}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <p className="text-xs text-muted-foreground">
          {t("settings.api_keys_mcp_hint", { url: `${window.location.origin}/mcp` })}
        </p>
      </CardContent>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={t("settings.api_keys_revoke")}
        description={t("settings.api_keys_revoke_confirm", { name: revoking?.name ?? "" })}
        confirmLabel={t("settings.api_keys_revoke")}
        variant="destructive"
        onConfirm={revoke}
      />
    </Card>
  );
}
