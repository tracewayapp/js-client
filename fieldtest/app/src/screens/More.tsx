import { useNavigate } from "react-router-dom";
import { showToast } from "../store";
import { L } from "../labels";

const ITEMS = [
  { id: "fm-more-orders", label: "Your orders", note: "Track, return or buy again" },
  { id: "fm-more-addresses", label: "Addresses", note: "Where we deliver" },
  { id: "fm-more-payments", label: "Payment methods", note: "Cards and vouchers" },
  { id: "fm-more-help", label: "Help", note: "Questions and contact" },
];

export function More() {
  const navigate = useNavigate();
  return (
    <div className="fm-more">
      <ul className="fm-menu-list">
        {ITEMS.map((it) => (
          <li key={it.id}>
            <button className="fm-menu-row" data-testid={it.id} id={it.id} onClick={() => showToast(`${it.label} is not part of this demo`)}>
              <strong>{it.label}</strong>
              <span className="fm-muted">{it.note}</span>
            </button>
          </li>
        ))}
        <li>
          <button className="fm-menu-row" data-testid="fm-more-diag" id="fm-more-diag" onClick={() => navigate("/diag")}>
            <strong>{L.more.diagnostics}</strong>
            <span className="fm-muted">Run details and test buttons</span>
          </button>
        </li>
      </ul>
    </div>
  );
}
