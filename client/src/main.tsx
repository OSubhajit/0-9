import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";
const rootEl = document.querySelector<HTMLElement>("#root");
if (!rootEl) throw new Error("Missing #root application element");
const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1, staleTime: 1_000 } } });
createRoot(rootEl).render(<StrictMode><QueryClientProvider client={queryClient}><div className="hatch-space-root" data-hatch-space-root><App /></div></QueryClientProvider></StrictMode>);
