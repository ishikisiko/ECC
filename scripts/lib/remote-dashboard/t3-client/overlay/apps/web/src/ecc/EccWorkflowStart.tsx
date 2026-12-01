import { useEffect, useState } from "react";
import { PlayIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../components/ui/select";
import { eccGet, eccPost } from "./api";

type Workflow = { name: string; version: number };

export function EccWorkflowStart({ onStarted }: { onStarted: (runId: string) => void }) {
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    let stopped = false;
    const read = () => eccGet("/api/remote/workflows/snapshot").then((value: unknown) => {
      if (!stopped) setWorkflows((value as { workflows: Workflow[] }).workflows);
    }).catch((failure: unknown) => { if (!stopped) setError(String(failure)); });
    void read();
    const timer = setInterval(() => void read(), 5000);
    return () => { stopped = true; clearInterval(timer); };
  }, []);
  const chosen = selected && workflows.some(workflow => workflow.name === selected) ? selected : workflows[0]?.name;
  const start = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await eccPost("/api/remote/workflows/start", { name: chosen, requestId }) as { runId: string };
      setRequestId(crypto.randomUUID());
      onStarted(result.runId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2">
      {error ? <span role="alert" className="max-w-60 text-xs text-destructive-foreground">{error}</span> : null}
      {workflows.length ? <>
        <Select value={chosen} onValueChange={value => { setSelected(value); setRequestId(crypto.randomUUID()); }}>
          <SelectTrigger size="sm" aria-label="选择工作流"><SelectValue /></SelectTrigger>
          <SelectPopup>{workflows.map(workflow => <SelectItem key={workflow.name} value={workflow.name}>{workflow.name}</SelectItem>)}</SelectPopup>
        </Select>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void start()}><PlayIcon />{busy ? "正在启动" : "运行"}</Button>
      </> : null}
    </div>
  );
}
