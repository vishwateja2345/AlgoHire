import { useState } from 'react';
import { Btn, CopyButton } from '../../ui/comp';
import { Dialog } from '../../ui/dialog';
import { QR } from '../../ui/graphics';
import { verifyUrl } from './admit-helpers';

export function CardQrButton({ token }: { token: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Btn variant="outline" onClick={() => setOpen(true)}>Show QR code</Btn>
      <Dialog open={open} onClose={() => setOpen(false)} title="Admit card verification code" actions={<CopyButton text={token} label="Copy verification code" />}>
        <div className="stack">
          <div style={{ marginInline: 'auto' }}>
            <QR text={verifyUrl(token)} size={224} label="QR code for this admit card" />
          </div>
          <p>Scan this QR code or enter the code below on the verification page.</p>
          <code style={{ overflowWrap: 'anywhere' }}>{token}</code>
        </div>
      </Dialog>
    </>
  );
}
