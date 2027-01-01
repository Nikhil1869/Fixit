import { Loader2 } from "lucide-react";

export default function BookingLoading() {
  return (
    <main className="page-container section-space">
      <div className="loading-status subtle mb-7" role="status" aria-live="polite">
        <Loader2 className="spinner accent" size={18} aria-hidden="true" />
        <span>Loading booking page…</span>
      </div>
      <div className="detail-grid" aria-hidden="true">
        <section>
          <div className="skeleton skeleton-eyebrow" />
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-lead" />
          <div className="surface space-y-5">
            <div className="skeleton skeleton-label" />
            <div className="skeleton skeleton-input" />
            <div className="slot-grid">
              <div className="skeleton skeleton-slot" />
              <div className="skeleton skeleton-slot" />
              <div className="skeleton skeleton-slot" />
              <div className="skeleton skeleton-slot" />
            </div>
            <div className="skeleton skeleton-button" />
          </div>
        </section>
        <aside className="surface space-y-4">
          <div className="skeleton skeleton-heading" />
          <div className="skeleton skeleton-line" />
          <div className="skeleton skeleton-line short" />
          <div className="skeleton skeleton-line" />
        </aside>
      </div>
    </main>
  );
}
