/* The examination-fee receipt: a printable document made from the Board's money ledger. Every figure on it is the ledger's own. */
import { HELPLINE } from '../../ui/shell';
import { fmtStamp } from '../../lib/format';
import { DocFoot, DocGrid, DocHead, DocSheet, DocTitle } from './official';
import type { DocCell } from './official';
import { fmtRs, refNo } from './kit';

export interface ReceiptData {
  exam: string;
  examShort: string;
  /** the ledger entry's number (its sequence), else a short form of the payment's identifier */
  ledgerSeq: number | null;
  paymentId: string;
  bankOrderId: string | null;
  candidate: string;
  rollNo: string;
  paidAt: string | null;
  waived: boolean;
  waiverText: string;
  /** the fee for the examination, and what was actually paid */
  feePaise: number;
  paidPaise: number;
  issuedAt: number;
  host: string;
}

export const receiptNumber = (d: Pick<ReceiptData, 'ledgerSeq' | 'paymentId'>): string => `R-${d.ledgerSeq !== null ? String(d.ledgerSeq).padStart(6, '0') : refNo(d.paymentId).replace(/-/g, '').slice(0, 8)}`;

/** Quote this to the helpline: it names the roll number, the receipt, the amount and the payment. */
export const verificationCode = (d: ReceiptData): string => `${d.rollNo} · ${receiptNumber(d)} · ${fmtRs(d.paidPaise)} · ${refNo(d.paymentId)}`;

export function ReceiptDoc({ d }: { d: ReceiptData }) {
  const no = receiptNumber(d);
  const code = verificationCode(d);
  const top: DocCell[] = [
    { label: 'Receipt number', value: no, mono: true },
    { label: d.waived ? 'Date recorded' : 'Date of payment', value: fmtStamp(d.paidAt), span: 2 },
    { label: d.waived ? 'Amount payable' : 'Amount paid', value: fmtRs(d.paidPaise), big: true },
    { label: 'Candidate', value: d.candidate || '—', span: 2 },
    { label: 'Roll number', value: d.rollNo || '—', mono: true },
    { label: 'Mode', value: d.waived ? 'Not applicable' : 'Online, through the bank' },
  ];
  const bottom: DocCell[] = d.waived
    ? [
        { label: 'Examination fee', value: fmtRs(d.feePaise) },
        { label: 'Fee waiver', value: d.waiverText || 'Waived in full', span: 2 },
        { label: 'Status', value: 'Fee waived' },
      ]
    : [
        { label: 'Payment reference', value: refNo(d.paymentId), mono: true, span: 2 },
        { label: 'Bank order', value: d.bankOrderId ? refNo(d.bankOrderId) : '—', mono: true },
        { label: 'Status', value: 'Paid in full' },
      ];
  return (
    <DocSheet label={d.waived ? 'Fee waiver receipt' : 'Examination fee receipt'} className="rc">
      <DocHead exam={d.exam} numberLabel="Receipt no." number={no} />
      <DocTitle id="rc-h">{d.waived ? 'Fee waiver receipt' : 'Examination fee receipt'}</DocTitle>
      <DocGrid cells={[...top, ...bottom]} />
      <div className="rc-verify">
        <p className="l">Verification code</p>
        <p className="code">{code}</p>
        <p>To check this receipt, call the helpline {HELPLINE} (Monday to Saturday, 9:00 to 18:00 IST) and quote the verification code. Receipts are not verified on the web.</p>
      </div>
      <DocFoot>
        <p>
          Issued {fmtStamp(d.issuedAt)} from {d.host}. Computer generated from the Board’s money ledger; no signature is required.
        </p>
      </DocFoot>
    </DocSheet>
  );
}
