import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

// Last-resort guard against a totally blank page: until this existed, a
// single render throw anywhere (e.g. reading a field the server did not
// send) unmounted the whole React tree and left the user staring at an
// empty black page with no error and no way back except reload. Now a
// render crash shows this screen instead, with the error and a reload
// button. It must never swallow the error silently — it shows it.
class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Number Game crashed:", error);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen bg-[var(--bg)] px-4 py-16 text-center text-[var(--text)]">
          <p className="text-lg font-bold">Something went wrong</p>
          <p className="mx-auto mt-2 max-w-md text-sm text-[var(--dim)]">
            The page hit an error instead of loading. Reloading usually
            fixes it — your login and balance are kept on the server.
          </p>
          <p className="mono mx-auto mt-3 max-w-md break-words border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--danger)]">
            {this.state.error.message}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 bg-[var(--accent)] px-4 py-2 font-bold text-[var(--accent-ink)]"
          >
            Reload the page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const rootEl = document.querySelector<HTMLElement>("#root");
if (!rootEl) throw new Error("Missing #root application element");
const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1, staleTime: 1_000 } } });
createRoot(rootEl).render(<StrictMode><QueryClientProvider client={queryClient}><div><ErrorBoundary><App /></ErrorBoundary></div></QueryClientProvider></StrictMode>);
