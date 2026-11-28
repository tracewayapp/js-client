import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { T } from "@telemetry";
import { cached, getCountries, getProduct, getPromos, getTerms, placeOrder } from "../data";
import { fill, L } from "../labels";
import { formatCents } from "../rng";
import {
  cart,
  checkoutForm,
  EMPTY_FORM,
  INITIAL_CART,
  lastOrder,
  setField,
  setLineQty,
  useStore,
  type CheckoutForm,
} from "../store";
import { Modal, Sheet } from "../components/ui";

/** Today on the device clock, as YYYY-MM-DD (the journey picks "+14d" from the run's start on the device clock). */
const todayYmd = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const WINDOWS = L.checkout.windows;
const INSTRUCTIONS = L.checkout.menuItems;
const DELIVERY_CENTS = 499;

const ymd = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
const parseYmd = (s: string) => new Date(`${s}T00:00:00Z`);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function useCartTitles() {
  const lines = useStore(cart);
  const [, bump] = useState(0);
  useEffect(() => {
    let live = true;
    for (const l of lines) {
      if (l.title) continue;
      cached(`p${l.productId}`, () => getProduct(l.productId)).then(
        (p) => {
          if (!live) return;
          cart.set((ls) => ls.map((x) => (x.productId === p.id && !x.title ? { ...x, title: p.title, priceCents: p.priceCents } : x)));
          bump((n) => n + 1);
        },
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [lines]);
  return lines;
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="fm-field">
      <span className="fm-field-label">{label}</span>
      {children}
      {hint ? <span className="fm-field-hint">{hint}</span> : null}
    </label>
  );
}

type TextKey = { [K in keyof CheckoutForm]: CheckoutForm[K] extends string ? K : never }[keyof CheckoutForm];
function text(f: CheckoutForm, key: TextKey) {
  return {
    value: f[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setField(key, e.target.value),
    "data-testid": `fm-checkout-${key}`,
    id: `fm-checkout-${key}`,
    name: key,
  };
}
type BoolKey = { [K in keyof CheckoutForm]: CheckoutForm[K] extends boolean ? K : never }[keyof CheckoutForm];
function check(f: CheckoutForm, key: BoolKey) {
  return {
    type: "checkbox" as const,
    checked: f[key],
    onChange: (e: ChangeEvent<HTMLInputElement>) => setField(key, e.target.checked),
    "data-testid": `fm-checkout-${key}`,
    id: `fm-checkout-${key}`,
    name: key,
  };
}

function CountrySheet({ value, onPick, onClose }: { value: string; onPick: (c: string) => void; onClose: () => void }) {
  const [countries, setCountries] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    cached("countries", getCountries).then(setCountries, () => {});
  }, []);
  const f = filter.trim().toLowerCase();
  const shown = f ? countries.filter((c) => c.toLowerCase().includes(f)) : countries;
  return (
    <Sheet testId="fm-checkout-country-sheet" title={L.checkout.countryPicker} onClose={onClose} className="fm-sheet-tall">
      <input
        type="search"
        className="fm-sheet-filter"
        aria-label={L.checkout.country}
        placeholder={L.checkout.country}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        data-testid="fm-checkout-country-filter"
      />
      <div className="fm-listbox" role="listbox" aria-label={L.checkout.country} data-testid="fm-checkout-country-list" id="fm-checkout-country-list">
        {shown.map((c) => (
          <button
            key={c}
            role="option"
            aria-selected={c === value}
            className={`fm-option${c === value ? " on" : ""}`}
            data-testid={`fm-checkout-country-option-${countries.indexOf(c)}`}
            data-value={c}
            onClick={() => onPick(c)}
          >
            {c}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

function DateSheet({ value, onPick, onClose }: { value: string; onPick: (d: string) => void; onClose: () => void }) {
  const todayStr = todayYmd();
  const today = parseYmd(todayStr);
  const start = value ? parseYmd(value) : today;
  const [month, setMonth] = useState({ y: start.getUTCFullYear(), m: start.getUTCMonth() });
  const first = new Date(Date.UTC(month.y, month.m, 1));
  const lead = (first.getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(month.y, month.m + 1, 0)).getUTCDate();
  const cells: Array<string | null> = [...Array.from({ length: lead }, () => null), ...Array.from({ length: days }, (_, i) => ymd(new Date(Date.UTC(month.y, month.m, i + 1))))];
  const shift = (n: number) => setMonth(({ y, m }) => ({ y: m + n < 0 ? y - 1 : m + n > 11 ? y + 1 : y, m: (m + n + 12) % 12 }));
  return (
    <Sheet testId="fm-checkout-date-sheet" title={L.checkout.datePicker} onClose={onClose}>
      <div className="fm-cal">
        <div className="fm-cal-head">
          <button className="fm-icon-btn" aria-label="Previous month" data-testid="fm-checkout-date-prev" onClick={() => shift(-1)}>
            ‹
          </button>
          <strong>
            {MONTHS[month.m]} {month.y}
          </strong>
          <button className="fm-icon-btn" aria-label="Next month" data-testid="fm-checkout-date-next" onClick={() => shift(1)}>
            ›
          </button>
        </div>
        <div className="fm-cal-grid">
          {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((d) => (
            <span key={d} className="fm-cal-dow">
              {d}
            </span>
          ))}
          {cells.map((d, i) =>
            d ? (
              <button
                key={d}
                className={`fm-cal-day${d === value ? " on" : ""}${d === todayStr ? " today" : ""}`}
                disabled={d < todayStr}
                data-date={d}
                data-testid={`fm-checkout-date-${d}`}
                onClick={() => onPick(d)}
              >
                {Number(d.slice(8))}
              </button>
            ) : (
              <span key={`e${i}`} />
            ),
          )}
        </div>
      </div>
    </Sheet>
  );
}

function EditSheet({ onClose }: { onClose: () => void }) {
  const lines = useStore(cart);
  return (
    <Sheet
      testId="fm-checkout-edit-sheet"
      title={L.checkout.edit}
      onClose={onClose}
      footer={
        <button className="fm-primary" data-testid="fm-checkout-edit-done" id="fm-checkout-edit-done" onClick={onClose}>
          {L.checkout.done}
        </button>
      }
    >
      {lines.map((l, i) => (
        <div className="fm-edit-line" key={`${l.productId}-${i}`}>
          <span className="fm-edit-title">{l.title || `Item ${l.productId}`}</span>
          <div className="fm-stepper fm-stepper-sm">
            <button aria-label="Fewer" data-testid={`fm-checkout-edit-minus-${i}`} onClick={() => setLineQty(i, l.qty - 1)}>
              −
            </button>
            <output>{l.qty}</output>
            <button aria-label="More" data-testid={`fm-checkout-edit-plus-${i}`} id={`fm-checkout-edit-plus-${i}`} onClick={() => setLineQty(i, l.qty + 1)}>
              +
            </button>
          </div>
        </div>
      ))}
    </Sheet>
  );
}

function Promo({ f }: { f: CheckoutForm }) {
  const [options, setOptions] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const seq = useRef(0);
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value;
    setField("promo", q);
    clearTimeout(timer.current);
    if (q.trim().length < 2) {
      setOptions([]);
      setOpen(false);
      return;
    }
    timer.current = setTimeout(() => {
      const mine = ++seq.current;
      getPromos(q.trim()).then(
        (codes) => {
          if (mine !== seq.current) return;
          setOptions(codes.slice(0, 8));
          setOpen(codes.length > 0);
        },
        () => {},
      );
    }, 250);
  };
  return (
    <div className="fm-promo">
      <Field label={L.checkout.promo} hint={f.promoApplied ? `${f.promoApplied} ✓` : undefined}>
        <input type="text" autoComplete="off" value={f.promo} onChange={onChange} data-testid="fm-checkout-promo" id="fm-checkout-promo" name="promo" />
      </Field>
      {open ? (
        <div className="fm-suggest" role="listbox" aria-label="Promo codes">
          {options.map((code, i) => (
            <button
              key={code}
              role="option"
              className="fm-option"
              data-testid={`fm-checkout-promo-option-${i}`}
              id={`fm-checkout-promo-option-${i}`}
              onClick={() => {
                setField("promo", code);
                setField("promoApplied", code);
                setOpen(false);
              }}
            >
              {code}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Checkout() {
  const f = useStore(checkoutForm);
  const lines = useCartTitles();
  const navigate = useNavigate();
  const [sheet, setSheet] = useState<"country" | "date" | "edit" | "terms" | "menu" | null>(null);
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState("");
  const subtotal = lines.reduce((s, l) => s + l.priceCents * l.qty, 0);
  const tipCents = Math.round((subtotal * f.tip) / 100);
  const total = subtotal + DELIVERY_CENTS + tipCents;

  const place = () => {
    setPlacing(true);
    setError("");
    placeOrder({ ...f, items: lines.map((l) => ({ productId: l.productId, qty: l.qty })), totalCents: total }).then(
      (order) => {
        lastOrder.set(order);
        checkoutForm.set({ ...EMPTY_FORM });
        cart.set(INITIAL_CART.map((l) => ({ ...l })));
        setPlacing(false);
        navigate("/checkout/done", { state: { order } });
      },
      (e) => {
        setPlacing(false);
        setError(`Could not place the order (${String(e?.message ?? e)})`);
      },
    );
  };

  return (
    <form className="fm-checkout" data-testid="fm-checkout-form" id="fm-checkout-form" onSubmit={(e) => e.preventDefault()} autoComplete="off">
      <section className="fm-form-section">
        <h2>{L.checkout.sections[0]}</h2>
        <Field label={L.checkout.name}>
          <input type="text" {...text(f, "name")} />
        </Field>
        <Field label={L.checkout.email}>
          <input type="email" inputMode="email" {...text(f, "email")} />
        </Field>
        <Field label={L.checkout.phone}>
          <input type="tel" inputMode="numeric" {...text(f, "phone")} />
        </Field>
        <label className="fm-switch-row">
          <span>{L.checkout.account}</span>
          <input role="switch" className="fm-switch" {...check(f, "account")} />
        </label>
        {f.account ? (
          <Field label={L.checkout.password}>
            <input type="password" autoComplete="new-password" {...text(f, "password")} />
          </Field>
        ) : null}
      </section>

      <section className="fm-form-section">
        <h2>{L.checkout.sections[1]}</h2>
        <Field label={L.checkout.address}>
          <textarea rows={2} {...text(f, "address")} />
        </Field>
        <div className="fm-row2">
          <Field label={L.checkout.city}>
            <input type="text" {...text(f, "city")} />
          </Field>
          <Field label={L.checkout.postcode}>
            <input type="text" {...text(f, "postcode")} />
          </Field>
        </div>
        <div className="fm-field">
          <span className="fm-field-label">{L.checkout.country}</span>
          <button type="button" className="fm-picker" data-testid="fm-checkout-country" id="fm-checkout-country" aria-haspopup="listbox" onClick={() => setSheet("country")}>
            {f.country || "Select"}
          </button>
        </div>
        <div className="fm-field">
          <span className="fm-field-label">{L.checkout.date}</span>
          <button type="button" className="fm-picker" data-testid="fm-checkout-date" id="fm-checkout-date" aria-haspopup="dialog" onClick={() => setSheet("date")}>
            {f.date || "Select"}
          </button>
        </div>
        <div className="fm-field">
          <span className="fm-field-label">{L.checkout.window}</span>
          <div className="fm-segmented" role="radiogroup" aria-label={L.checkout.window}>
            {WINDOWS.map((w, i) => (
              <label key={w} className={`fm-seg${f.window === i ? " on" : ""}`} data-testid={`fm-checkout-window-${i}`} id={`fm-checkout-window-${i}`}>
                <input type="radio" name="window" value={i} checked={f.window === i} onChange={() => setField("window", i)} />
                {w}
              </label>
            ))}
          </div>
        </div>
        <label className="fm-check">
          <input {...check(f, "door")} /> {L.checkout.door}
        </label>
        <label className="fm-check">
          <input {...check(f, "gift")} /> {L.checkout.gift}
        </label>
        {f.gift ? (
          <Field label={L.checkout.giftNote}>
            <textarea rows={2} {...text(f, "giftnote")} />
          </Field>
        ) : null}
      </section>

      <section className="fm-form-section">
        <h2>{L.checkout.sections[2]}</h2>
        <Field label={L.checkout.card}>
          <T.Mask className="fm-input-wrap">
            <input type="text" inputMode="numeric" autoComplete="off" {...text(f, "card")} />
          </T.Mask>
        </Field>
        <div className="fm-row2">
          <Field label={L.checkout.expiry}>
            <input type="text" inputMode="numeric" placeholder="MM/YY" {...text(f, "expiry")} />
          </Field>
          <Field label={L.checkout.cvv}>
            <T.Blank className="fm-input-wrap">
              <input type="text" inputMode="numeric" autoComplete="off" {...text(f, "cvv")} />
            </T.Blank>
          </Field>
        </div>
        <Field label={L.checkout.cardName}>
          <input type="text" {...text(f, "cardname")} />
        </Field>
        <label className="fm-check">
          <input {...check(f, "savecard")} /> {L.checkout.saveCard}
        </label>
        <Field label={L.checkout.tip} hint={<span className="fm-tip-value">{fill(L.checkout.tipValue, { n: f.tip })}</span>}>
          <input type="range" min={0} max={30} step={1} value={f.tip} onChange={(e) => setField("tip", Number(e.target.value))} data-testid="fm-checkout-tip" id="fm-checkout-tip" name="tip" />
        </Field>
        <Promo f={f} />
      </section>

      <section className="fm-form-section">
        <h2>{L.checkout.sections[3]}</h2>
        <h3 className="fm-label">{L.checkout.summary}</h3>
        <ul className="fm-summary-list">
          {lines.map((l, i) => (
            <li key={`${l.productId}-${i}`}>
              <span>
                {l.qty} × {l.title || `Item ${l.productId}`}
              </span>
              <span className="fm-num">{formatCents(l.priceCents * l.qty)}</span>
            </li>
          ))}
          <li className="fm-muted">
            <span>Delivery</span>
            <span className="fm-num">{formatCents(DELIVERY_CENTS)}</span>
          </li>
          <li className="fm-muted">
            <span>Tip</span>
            <span className="fm-num">{formatCents(tipCents)}</span>
          </li>
          <li className="fm-total">
            <span>Total</span>
            <span className="fm-num">{formatCents(total)}</span>
          </li>
        </ul>
        <div className="fm-review-actions">
          <button type="button" className="fm-secondary" data-testid="fm-checkout-edit" id="fm-checkout-edit" onClick={() => setSheet("edit")}>
            {L.checkout.edit}
          </button>
          <div className="fm-menu-wrap">
            <button type="button" className="fm-secondary" data-testid="fm-checkout-menu" id="fm-checkout-menu" aria-haspopup="menu" onClick={() => setSheet(sheet === "menu" ? null : "menu")}>
              {L.checkout.menu} ⋮
            </button>
            {sheet === "menu" ? (
              <div className="fm-menu" role="menu" data-testid="fm-checkout-menu-list">
                {INSTRUCTIONS.map((m, i) => (
                  <button
                    type="button"
                    role="menuitem"
                    key={m}
                    className="fm-option"
                    data-testid={`fm-checkout-menu-item-${i}`}
                    id={`fm-checkout-menu-item-${i}`}
                    onClick={() => {
                      setField("instructions", m);
                      setSheet(null);
                    }}
                  >
                    {m}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
        {f.instructions ? <p className="fm-muted">Instructions: {f.instructions}</p> : null}
        <p className="fm-loyalty">
          {L.checkout.loyalty}{" "}
          <span className={T.markerMaskClass || undefined} data-testid="fm-checkout-loyalty" id="fm-checkout-loyalty">
            LOY-88442211
          </span>
        </p>
        <p>
          <button type="button" className="fm-link-btn" data-testid="fm-checkout-terms" id="fm-checkout-terms" onClick={() => setSheet("terms")}>
            {L.checkout.terms}
          </button>
          {f.termsAccepted ? <span className="fm-muted"> · accepted</span> : null}
        </p>
        <div className="fm-field">
          <span className="fm-field-label">{L.checkout.rating}</span>
          <div className="fm-rating" role="radiogroup" aria-label="Rating">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                type="button"
                key={n}
                role="radio"
                aria-checked={f.rating === n}
                aria-label={`${n} stars`}
                className={`fm-star${n <= f.rating ? " on" : ""}`}
                data-testid={`fm-checkout-rating-${n}`}
                id={`fm-checkout-rating-${n}`}
                onClick={() => setField("rating", n)}
              >
                ★
              </button>
            ))}
          </div>
        </div>
        <Field label={L.checkout.notes}>
          <textarea rows={4} {...text(f, "notes")} />
        </Field>
        {error ? <p className="fm-error">{error}</p> : null}
        <button type="button" className="fm-primary fm-place" data-testid="fm-checkout-place" id="fm-checkout-place" disabled={placing} onClick={place}>
          {L.checkout.place}
        </button>
      </section>

      {sheet === "country" ? (
        <CountrySheet
          value={f.country}
          onClose={() => setSheet(null)}
          onPick={(c) => {
            setField("country", c);
            setSheet(null);
          }}
        />
      ) : null}
      {sheet === "date" ? (
        <DateSheet
          value={f.date}
          onClose={() => setSheet(null)}
          onPick={(d) => {
            setField("date", d);
            setSheet(null);
          }}
        />
      ) : null}
      {sheet === "edit" ? <EditSheet onClose={() => setSheet(null)} /> : null}
      {sheet === "terms" ? (
        <Modal
          testId="fm-checkout-terms-dialog"
          title={L.checkout.terms}
          onClose={() => setSheet(null)}
          footer={
            <button
              type="button"
              className="fm-primary"
              data-testid="fm-checkout-terms-agree"
              id="fm-checkout-terms-agree"
              onClick={() => {
                setField("termsAccepted", true);
                setSheet(null);
              }}
            >
              {L.checkout.agree}
            </button>
          }
        >
          <TermsText />
        </Modal>
      ) : null}
    </form>
  );
}

function TermsText() {
  const [text, setText] = useState("");
  useEffect(() => {
    cached("terms", getTerms).then((t) => setText(t.text), () => {});
  }, []);
  return (
    <div className="fm-terms-text" data-testid="fm-checkout-terms-text" id="fm-checkout-terms-text">
      {text}
    </div>
  );
}

export function CheckoutDone() {
  const loc = useLocation();
  const stored = useStore(lastOrder);
  const order = (loc.state as { order?: string } | null)?.order ?? stored;
  const navigate = useNavigate();
  return (
    <div className="fm-success" data-testid="fm-checkout-success" id="fm-checkout-success">
      <div className="fm-success-mark" aria-hidden="true">
        ✓
      </div>
      <h2>{L.checkout.success}</h2>
      <p>{fill(L.checkout.successDetail, { order: order ?? "—" })}</p>
      <button className="fm-primary" data-testid="fm-checkout-continue" id="fm-checkout-continue" onClick={() => navigate("/")}>
        {L.nav.home}
      </button>
    </div>
  );
}
