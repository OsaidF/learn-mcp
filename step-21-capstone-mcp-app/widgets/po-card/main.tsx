import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/inventory.css";
import { PoCard } from "./PoCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCard />
  </StrictMode>,
);
