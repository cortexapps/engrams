import { Link, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { ErrorFallback } from "./ErrorBoundary";

export function RouteError({ reset }: ErrorComponentProps) {
  const router = useRouter();
  return (
    <ErrorFallback
      onRetry={() => {
        void router.invalidate();
        reset();
      }}
    />
  );
}

export function RouteNotFound() {
  return (
    <div className="flex min-h-48 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">Page not found</h1>
      <p className="text-sm text-muted-foreground">Check the address or return to your sessions.</p>
      <Link to="/sessions" className="text-sm underline underline-offset-4">
        Go to sessions
      </Link>
    </div>
  );
}
