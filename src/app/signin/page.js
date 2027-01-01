import SignIn from "@/components/SignIn";
import {
  formatServiceName,
  getBookingServiceFromPath,
  getSafeRedirectPath,
} from "@/lib/safe-redirect";

export default async function SignInPage({ searchParams }) {
  const params = await searchParams;
  const nextPath = getSafeRedirectPath(params?.next, "");
  const bookingService = getBookingServiceFromPath(nextPath);
  return (
    <main className="auth-container">
      <div className="surface">
        <span className="eyebrow">Good to see you again</span>
        <h1 className="page-title">Welcome back.</h1>
        <p className="subtle mb-7">Sign in to plan your next service or manage your work.</p>
        {params?.registered ? (
          <p className="feedback success" role="status">
            {bookingService
              ? `Account created. Sign in to continue booking ${formatServiceName(bookingService)}.`
              : "Account created. You can now sign in."}
          </p>
        ) : bookingService ? (
          <p className="feedback info" role="status">
            Sign in or create an account to continue booking {formatServiceName(bookingService)}.
          </p>
        ) : null}
        <SignIn nextPath={nextPath} />
      </div>
    </main>
  );
}
