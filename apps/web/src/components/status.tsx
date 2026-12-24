import type { JobHealth, RunState } from '@gitvault/contracts';
import { HEALTH, RUN_STATE } from '../lib/format';
import { Badge, Spinner } from './ui';

export function HealthBadge({ health }: { health: JobHealth }) {
  const h = HEALTH[health];
  return <Badge tone={h.tone} dot>{h.label}</Badge>;
}

export function RunStateBadge({ state }: { state: RunState }) {
  const s = RUN_STATE[state];
  return (
    <Badge tone={s.tone}>
      {state === 'running' && <Spinner className="h-3 w-3" />}
      {s.label}
    </Badge>
  );
}
