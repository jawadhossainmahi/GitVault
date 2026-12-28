import { useState, type ReactNode } from 'react';
import { ChoiceCard, Field, Input } from './ui';

/**
 * Who allowed this backup. Most jobs back up the owner's own code, so that is one click;
 * someone else's code (an employer's, a client's) still needs a written record of the permission.
 * The API keeps a plain `authorizedBy` text: "My own code" is stored as OWN_CODE.
 */
export const OWN_CODE = 'Me (my own code)';

/** True for OWN_CODE and for older jobs where the owner typed "Me ..." by hand. */
export function isOwnCode(authorizedBy: string): boolean {
  return /^\s*me\b/i.test(authorizedBy);
}

/** For the job page: "My own code", or "Someone else's code" with who allowed it underneath. */
export function describeAuthorization(authorizedBy: string): ReactNode {
  if (isOwnCode(authorizedBy)) return 'My own code';
  return <>Someone else's code<span className="block text-[13px] text-muted">Permission: {authorizedBy}</span></>;
}

export function AuthorizationField({ value, onChange, idPrefix }: {
  value: string;
  onChange: (authorizedBy: string) => void;
  idPrefix: string;
}) {
  // Kept apart from `value` so typing "Me" in the permission box doesn't flip the choice.
  const [own, setOwn] = useState(() => value.trim() === '' || isOwnCode(value));
  const [other, setOther] = useState(() => (isOwnCode(value) ? '' : value));
  const [touched, setTouched] = useState(false); // "required" shows once the box was left empty
  const name = `${idPrefix}-whose`;
  const inputId = `${idPrefix}-by`;

  return (
    <fieldset className="space-y-2.5">
      <legend className="mb-1.5 text-[13px] font-medium text-fg">Whose code is this?</legend>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <ChoiceCard name={name} icon="user" checked={own} title="My own code"
          onChange={() => { setOwn(true); onChange(OWN_CODE); }}>
          Your repository, or code you wrote. Nothing else to fill in.
        </ChoiceCard>
        <ChoiceCard name={name} icon="users" checked={!own} title="Someone else's code"
          onChange={() => { setOwn(false); onChange(other); }}>
          An employer's, a client's or a team's. Note who allowed the backup.
        </ChoiceCard>
      </div>
      {!own && (
        <Field label="Who gave permission?" htmlFor={inputId}
          error={touched && !other.trim() ? 'Say who allowed this backup.' : undefined}
          hint='For your records, e.g. "Team lead, email 2026-12-01". GitVault only stores it.'>
          <Input id={inputId} value={other} maxLength={200} autoFocus onBlur={() => setTouched(true)}
            onChange={(e) => { setOther(e.target.value); onChange(e.target.value); }} />
        </Field>
      )}
    </fieldset>
  );
}
