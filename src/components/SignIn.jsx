import AuthForm from "@/components/AuthForm";
export default function SignIn({ nextPath = "" }) {
  return <AuthForm nextPath={nextPath} />;
}
