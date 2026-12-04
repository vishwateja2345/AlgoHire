/* /checkout/:orderId: the bank's hosted payment page, played by the payment-gateway simulator.

   Deliberately not the portal: no site chrome, a different look, and a banner saying it is a simulator. The buttons call the demo
   endpoint that stands in for "the candidate pays (or fails to pay) at the bank"; the portal learns the result the way it would in
   production, from the bank's callback and its own status check, and the fee page polls until it does. */
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, api, fmtInr } from '../../lib/api';
import { fmtStamp } from '../../lib/format';
import { useApi, useDocTitle } from '../../lib/hooks';
import { Icon } from '../../ui/Icon';
import { BOARD } from '../../ui/shell';
import { ServerError } from './kit';
import './checkout.css';

interface Order {
  orderId: string;
  status: 'CREATED' | 'PENDING' | 'CAPTURED' | 'FAILED' | 'EXPIRED' | string;
  amountPaise: number;
  capturedAmountPaise?: number;
  receipt?: string;
  examId?: string;
  currency?: string;
  createdAt?: string;
}

type Method = 'card' | 'upi' | 'netbanking';
const METHODS: Array<{ id: Method; label: string }> = [
  { id: 'card', label: 'Card' },
  { id: 'upi', label: 'UPI' },
  { id: 'netbanking', label: 'Net banking' },
];

const WHAT: Record<string, { item: string; back: string }> = {
  fee: { item: 'Examination fee', back: '/portal/fee' },
  objection: { item: 'Answer-key objection fee', back: '/portal/answer-key' },
};

export default function Checkout() {
  useDocTitle('Bank payment page (simulator)');
  const { orderId = '' } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const what = WHAT[sp.get('for') ?? 'fee'] ?? WHAT.fee!;
  const intent = sp.get('intent');
  const [method, setMethod] = useState<Method>('card');
  const [busy, setBusy] = useState<'success' | 'fail' | null>(null);
  const [error, setError] = useState<unknown>(null);

  const order = useApi<Order>(`/api/v1/demo/pay/${encodeURIComponent(orderId)}`, { anonymous: true, pollMs: (d) => (d?.status === 'CREATED' ? 6000 : null) });
  const o = order.data;

  const back = (result: 'success' | 'fail' | 'cancel') => nav(`${what.back}?from=bank&result=${result}${intent ? `&intent=${encodeURIComponent(intent)}` : ''}`, { replace: true });

  const act = async (outcome: 'success' | 'fail') => {
    setBusy(outcome);
    setError(null);
    try {
      await api(`/api/v1/demo/pay/${encodeURIComponent(orderId)}`, { method: 'POST', body: { outcome }, anonymous: true });
      back(outcome);
    } catch (e) {
      // the bank already holds a payment for this order: that is "paid", not a failure
      if (e instanceof ApiError && e.code === 'ORDER_ALREADY_CAPTURED') back('success');
      else {
        setError(e);
        void order.reload();
      }
    } finally {
      setBusy(null);
    }
  };

  const open = o?.status === 'CREATED';
  return (
    <div className="bank">
      <div className="bank-sim" role="note">
        <Icon name="info" size={16} />
        <span>
          <b>Bank payment page (simulator).</b> No real money moves. In a live system this page belongs to the candidate’s bank, not to the Board.
        </span>
      </div>
      <header className="bank-top">
        <div className="in">
          <span className="logo" aria-hidden="true">
            <Icon name="landmark" size={22} />
          </span>
          <div>
            <b>Secure payment</b>
            <small>Hosted by the payment gateway</small>
          </div>
          <span className="lock">
            <Icon name="lock" size={15} /> Encrypted session
          </span>
        </div>
      </header>

      <main id="main" className="bank-main">
        {order.data === undefined && !order.error ? (
          <p className="bank-wait" role="status">
            Opening your order…
          </p>
        ) : null}

        {order.error && !o ? (
          <section className="bank-card" aria-labelledby="bk-err">
            <h1 id="bk-err">We could not open this order</h1>
            <ServerError error={order.error} title="The bank could not find this order" onRetry={() => void order.reload()} />
            <p>
              <Link to={what.back}>Return to the portal</Link>
            </p>
          </section>
        ) : null}

        {o ? (
          <div className="bank-grid">
            <section className="bank-card sum" aria-labelledby="bk-sum">
              <h1 id="bk-sum">Order summary</h1>
              <dl>
                <div>
                  <dt>Merchant</dt>
                  <dd>{BOARD}</dd>
                </div>
                <div>
                  <dt>Paying for</dt>
                  <dd>{what.item}</dd>
                </div>
                <div>
                  <dt>Order ID</dt>
                  <dd className="mono">{o.orderId}</dd>
                </div>
                {o.receipt ? (
                  <div>
                    <dt>Merchant reference</dt>
                    <dd className="mono">{o.receipt}</dd>
                  </div>
                ) : null}
                {o.createdAt ? (
                  <div>
                    <dt>Order created</dt>
                    <dd>{fmtStamp(o.createdAt)}</dd>
                  </div>
                ) : null}
              </dl>
              <div className="amt">
                <span>Amount payable</span>
                <b>{fmtInr(o.amountPaise)}</b>
              </div>
            </section>

            <section className="bank-card pay" aria-labelledby="bk-pay">
              <h2 id="bk-pay">Pay with</h2>
              {!open ? (
                <div className="bank-state" role="status">
                  <Icon name={o.status === 'CAPTURED' ? 'check-circle' : 'alert-circle'} size={22} />
                  <div>
                    <b>
                      {o.status === 'CAPTURED' ? 'This order has been paid' : o.status === 'PENDING' ? 'This order is being processed' : o.status === 'FAILED' ? 'This payment failed' : o.status === 'EXPIRED' ? 'This order has expired' : `This order is ${o.status.toLowerCase()}`}
                    </b>
                    <p>No further payment is possible on it. Return to the portal: it shows the outcome as soon as the bank has confirmed it to the Board.</p>
                    <button type="button" className="bank-btn pri" onClick={() => back(o.status === 'CAPTURED' ? 'success' : o.status === 'FAILED' ? 'fail' : 'cancel')}>
                      Return to the portal
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="bank-tabs" role="tablist" aria-label="Payment method">
                    {METHODS.map((m) => (
                      <button key={m.id} type="button" role="tab" aria-selected={method === m.id} aria-controls={`bk-panel-${m.id}`} id={`bk-tab-${m.id}`} onClick={() => setMethod(m.id)}>
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <div role="tabpanel" id={`bk-panel-${method}`} aria-labelledby={`bk-tab-${method}`} className="bank-panel">
                    {method === 'card' ? (
                      <div className="fields">
                        <label>
                          Card number
                          <input disabled placeholder="•••• •••• •••• ••••" />
                        </label>
                        <label>
                          Name on card
                          <input disabled />
                        </label>
                        <label>
                          Expiry
                          <input disabled placeholder="MM / YY" />
                        </label>
                        <label>
                          CVV
                          <input disabled placeholder="•••" />
                        </label>
                      </div>
                    ) : null}
                    {method === 'upi' ? (
                      <div className="fields">
                        <label>
                          UPI ID
                          <input disabled placeholder="name@bank" />
                        </label>
                      </div>
                    ) : null}
                    {method === 'netbanking' ? (
                      <div className="fields">
                        <label>
                          Your bank
                          <select disabled>
                            <option>Choose your bank</option>
                          </select>
                        </label>
                      </div>
                    ) : null}
                    <p className="inert">These fields are for show. The simulator asks for nothing and stores nothing: use the buttons below.</p>
                  </div>

                  {error ? <ServerError error={error} title="The bank could not complete this" /> : null}

                  <div className="bank-actions">
                    <button type="button" className="bank-btn pri" disabled={busy !== null} onClick={() => void act('success')}>
                      {busy === 'success' ? 'Processing…' : `Pay ${fmtInr(o.amountPaise)}`}
                    </button>
                    <button type="button" className="bank-btn bad" disabled={busy !== null} onClick={() => void act('fail')}>
                      {busy === 'fail' ? 'Processing…' : 'Fail payment'}
                    </button>
                    <button type="button" className="bank-btn link" disabled={busy !== null} onClick={() => back('cancel')}>
                      Cancel
                    </button>
                  </div>
                  <p className="bank-note" role="status">
                    {busy ? 'Do not press back or refresh while the payment is processed.' : 'After you pay, you are returned to the portal, which confirms the payment with the bank by itself.'}
                  </p>
                </>
              )}
            </section>
          </div>
        ) : null}
      </main>
      <footer className="bank-foot">Payment gateway simulator · every order here is for a fictional examination · order {orderId}</footer>
    </div>
  );
}
