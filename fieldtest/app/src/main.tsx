// Launch settings first (02-APP-SPEC.md §6), before anything else reads them.
import { settings } from "./settings";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { T } from "@telemetry";
import { Shell } from "./Shell";
import { Home } from "./screens/Home";
import { ProductScreen } from "./screens/Product";
import { Markets } from "./screens/Markets";
import { Feed } from "./screens/Feed";
import { Checkout, CheckoutDone } from "./screens/Checkout";
import { Search } from "./screens/Search";
import { More } from "./screens/More";
import { Diagnostics } from "./screens/Diagnostics";
import "./styles.css";

void settings;

const router = createBrowserRouter([
  {
    path: "/",
    element: <Shell />,
    children: [
      { index: true, element: <Home /> },
      { path: "product/:id", element: <ProductScreen /> },
      { path: "markets", element: <Markets /> },
      { path: "feed", element: <Feed /> },
      { path: "checkout", element: <Checkout /> },
      { path: "checkout/done", element: <CheckoutDone /> },
      { path: "search", element: <Search /> },
      { path: "more", element: <More /> },
      { path: "diag", element: <Diagnostics /> },
      { path: "*", element: <Home /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <T.Root router={router}>
    <RouterProvider router={router} />
  </T.Root>,
);
