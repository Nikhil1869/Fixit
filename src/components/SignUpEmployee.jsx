import AuthForm from "@/components/AuthForm";
import { getSafeRedirectPath } from "@/lib/safe-redirect";

export default async function SignUpEmployee({ searchParams } = {}) {
  const params = await searchParams;
  const nextPath = getSafeRedirectPath(params?.next, "");
  return (
    <div className="auth-container wide">
      <div className="surface">
        <span className="eyebrow">Your skills, your schedule</span>
        <h1 className="page-title">Join as a provider.</h1>
        <p className="subtle mb-7">Offer a service, set your hours, and manage your requests.</p>
        <AuthForm mode="provider" nextPath={nextPath} />
      </div>
    </div>
  );
}
