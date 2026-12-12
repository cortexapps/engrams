import { ErrorBoundary } from "./components/ErrorBoundary";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { TransportProvider } from "@connectrpc/connect-query";
import { createConnectTransport } from "@connectrpc/connect-web";
import { AuthProvider, useOptionalAuth } from "./auth/AuthProvider";
import { RPC_BASE, API_CREDENTIALS } from "./lib/base";
import { router } from "./router";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 0,
      refetchOnWindowFocus: false,
    },
  },
});

// Connect requests use the same deployment credentials as REST requests.
const transport = createConnectTransport({
  baseUrl: RPC_BASE,
  fetch: (input, init) =>
    fetch(input, { ...init, credentials: API_CREDENTIALS, cache: "no-store" }),
});

function InnerApp() {
  const auth = useOptionalAuth();
  return <RouterProvider router={router} context={{ auth }} />;
}

export function App() {
  return (
    <ErrorBoundary>
      <TransportProvider transport={transport}>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <InnerApp />
          </AuthProvider>
        </QueryClientProvider>
      </TransportProvider>
    </ErrorBoundary>
  );
}
