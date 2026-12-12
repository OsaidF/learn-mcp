import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { PlanUsage } from "./PlanUsage";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsage />
  </StrictMode>,
);
