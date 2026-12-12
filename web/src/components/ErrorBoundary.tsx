import { Component, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

export function ErrorFallback({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 rounded-lg border bg-card p-6 text-center text-card-foreground"
    >
      <h2 className="text-lg font-semibold">This view could not load</h2>
      <p className="text-sm text-muted-foreground">
        Try again. If the problem continues, reload the page.
      </p>
      <Button variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <ErrorFallback onRetry={() => this.setState({ failed: false })} />;
    }
    return this.props.children;
  }
}
