import AuthForm from "@/components/AuthForm";
import {
  formatServiceName,
  getBookingServiceFromPath,
  getSafeRedirectPath,
} from "@/lib/safe-redirect";

export default async function SignUpCustomer({ searchParams } = {}) {
  const params = await searchParams;
  const nextPath = getSafeRedirectPath(params?.next, "");
  const bookingService = getBookingServiceFromPath(nextPath);
  return (
    <div className="auth-container wide">
      <div className="surface">
        <span className="eyebrow">Make life a little simpler</span>
        <h1 className="page-title">Create your account.</h1>
        <p className="subtle mb-7">Your next helping hand starts here.</p>
        {bookingService && (
          <p className="feedback info" role="status">
            We’ll sign you in and take you straight to book {formatServiceName(bookingService)}.
          </p>
        )}
        <AuthForm mode="customer" nextPath={nextPath} />
      </div>
    </div>
  );
}
