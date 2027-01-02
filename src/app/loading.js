import { Loader2 } from "lucide-react";

export default function Loading() {
  return (
    <div className="loading-block section-space" role="status" aria-live="polite">
      <span className="loading-status">
        <Loader2 className="spinner accent" size={20} aria-hidden="true" />
        <span>Loading your page…</span>
      </span>
    </div>
  );
}
