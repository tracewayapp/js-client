import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import Constants from "expo-constants";
import {
  TracewayErrorBoundary,
  TracewayMask,
  TracewayProvider,
  currentSessionId,
  flush,
  getInstanceId,
  recordNavigation,
  setAttribute,
  startInteraction,
  useTraceway,
} from "@tracewayapp/react-native";

/**
 * The demo is a small shop: a home screen, a catalog, a checkout form and a diagnostics screen. Every screen has
 * something session replay has to get right (text, pictures, a scrolling list, inputs, a switch, a dialog, masked
 * content) and every button on Diagnostics sends one kind of telemetry. The end-to-end run in CI drives the same
 * app by its `testID`s.
 */

const extra = (Constants.expoConfig?.extra ?? {}) as {
  tracewayToken?: string;
  tracewayUrl?: string;
  e2eRun?: string;
  recordAllSessions?: boolean;
  fixtureUrl?: string;
};
const TOKEN = extra.tracewayToken || "";
const FIXTURE_URL = extra.fixtureUrl || "https://httpbin.org";

type Screen = "home" | "catalog" | "product" | "checkout" | "diagnostics";

const ROUTES: Record<Screen, { path: (id?: number) => string; route: string }> = {
  home: { path: () => "/home", route: "/home" },
  catalog: { path: () => "/catalog", route: "/catalog" },
  product: { path: (id) => `/catalog/${id}`, route: "/catalog/:id" },
  checkout: { path: () => "/checkout", route: "/checkout" },
  diagnostics: { path: () => "/diagnostics", route: "/diagnostics" },
};

const PRODUCTS = Array.from({ length: 40 }, (_, index) => ({
  id: index + 1,
  name: `Product ${index + 1}`,
  price: 5 + ((index * 7) % 40),
}));

const SAMPLE_IMAGE = require("./assets/sample.png");

function Button({
  label,
  testID,
  onPress,
  tone = "primary",
}: {
  label: string;
  testID: string;
  onPress: () => void;
  tone?: "primary" | "plain" | "danger";
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        tone === "plain" && styles.buttonPlain,
        tone === "danger" && styles.buttonDanger,
        pressed && styles.buttonPressed,
      ]}
    >
      <Text style={[styles.buttonLabel, tone === "plain" && styles.buttonLabelPlain]}>
        {label}
      </Text>
    </Pressable>
  );
}

function Header({ title, onBack }: { title: string; onBack?: () => void }) {
  return (
    <View style={styles.header}>
      {onBack ? (
        <Pressable testID="back" onPress={onBack} style={styles.back}>
          <Text style={styles.backLabel}>‹ Back</Text>
        </Pressable>
      ) : null}
      <Text testID="screen-title" style={styles.title}>
        {title}
      </Text>
    </View>
  );
}

function Home({ go }: { go: (screen: Screen) => void }) {
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Header title="Traceway Shop" />
      <Image testID="hero" source={SAMPLE_IMAGE} style={styles.hero} />
      <Text style={styles.lead}>
        A demo of @tracewayapp/react-native: telemetry from JavaScript, session replay from the
        native recorder.
      </Text>
      <View style={styles.card}>
        <Text style={styles.label}>Session</Text>
        <Text testID="session-id" style={styles.mono}>
          {currentSessionId() ?? "none"}
        </Text>
        <Text style={styles.label}>Instance</Text>
        <Text style={styles.mono}>{getInstanceId() ?? "none"}</Text>
        {TOKEN ? null : (
          <Text style={styles.warning}>
            TRACEWAY_TOKEN was not set when the app was built: nothing is sent.
          </Text>
        )}
      </View>
      <Button label="Browse the catalog" testID="open-catalog" onPress={() => go("catalog")} />
      <Button label="Checkout" testID="open-checkout" onPress={() => go("checkout")} />
      <Button
        label="Diagnostics"
        testID="open-diagnostics"
        tone="plain"
        onPress={() => go("diagnostics")}
      />
    </ScrollView>
  );
}

function Catalog({
  back,
  open,
}: {
  back: () => void;
  open: (id: number) => void;
}) {
  return (
    <View style={styles.fill}>
      <View style={styles.padded}>
        <Header title="Catalog" onBack={back} />
      </View>
      <FlatList
        testID="catalog-list"
        data={PRODUCTS}
        keyExtractor={(item) => String(item.id)}
        renderItem={({ item }) => (
          <Pressable
            testID={`product-${item.id}`}
            onPress={() => open(item.id)}
            style={styles.row}
          >
            <Image source={SAMPLE_IMAGE} style={styles.thumbnail} />
            <View style={styles.fill}>
              <Text style={styles.rowTitle}>{item.name}</Text>
              <Text style={styles.muted}>In stock</Text>
            </View>
            <Text style={styles.price}>${item.price}</Text>
          </Pressable>
        )}
      />
    </View>
  );
}

function Product({ id, back, buy }: { id: number; back: () => void; buy: () => void }) {
  const product = PRODUCTS[id - 1] ?? PRODUCTS[0]!;
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Header title={product.name} onBack={back} />
      <Image source={SAMPLE_IMAGE} style={styles.hero} />
      <Text style={styles.price}>${product.price}</Text>
      <Text style={styles.lead}>
        A sturdy example product. It exists so the replay has a detail screen with a route
        template, /catalog/:id.
      </Text>
      <Button label="Buy now" testID="buy-now" onPress={buy} />
    </ScrollView>
  );
}

function Checkout({ back }: { back: () => void }) {
  const { captureException, track } = useTraceway();
  const [name, setName] = useState("");
  const [card, setCard] = useState("");
  const [gift, setGift] = useState(false);
  const [status, setStatus] = useState("Not paid yet");
  const [confirming, setConfirming] = useState(false);

  const pay = () => {
    const checkout = startInteraction("checkout", { gift });
    checkout.run(() => {
      fetch(`${FIXTURE_URL}/status/500`)
        .then((response) => {
          if (!response.ok) throw new Error(`Payment failed: HTTP ${response.status}`);
          setStatus("Paid");
          checkout.end();
        })
        .catch((error) => {
          checkout.captureException(error, { "checkout.step": "payment" });
          track("checkout_failed", { step: "payment" });
          setStatus("Payment failed");
          checkout.end(true);
        });
    });
  };

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Header title="Checkout" onBack={back} />
      <Text style={styles.label}>Name on the order</Text>
      <TextInput
        testID="name-input"
        value={name}
        onChangeText={setName}
        placeholder="Ada Lovelace"
        style={styles.input}
      />
      <Text style={styles.label}>Card number</Text>
      <TracewayMask>
        <TextInput
          testID="card-input"
          value={card}
          onChangeText={setCard}
          placeholder="4242 4242 4242 4242"
          keyboardType="number-pad"
          style={styles.input}
        />
        <Text style={styles.muted}>Card on file: 4242 4242 4242 4242</Text>
      </TracewayMask>
      <TracewayMask mode="blank" style={styles.blank}>
        <Text>Security code 987</Text>
      </TracewayMask>
      <View style={styles.switchRow}>
        <Text style={styles.rowTitle}>Send as a gift</Text>
        <Switch testID="gift-switch" value={gift} onValueChange={setGift} />
      </View>
      <Text testID="payment-status" style={styles.status}>
        {status}
      </Text>
      <Button label="Pay" testID="pay" onPress={() => setConfirming(true)} />
      <Button
        label="Report a handled error"
        testID="handled-error"
        tone="plain"
        onPress={() => {
          try {
            JSON.parse("{not json");
          } catch (error) {
            captureException(error, { "checkout.step": "parse" });
            setStatus("Handled error reported");
          }
        }}
      />
      <Modal visible={confirming} transparent animationType="fade" onRequestClose={() => setConfirming(false)}>
        <View style={styles.backdrop}>
          <View style={styles.dialog}>
            <Text style={styles.rowTitle}>Confirm payment</Text>
            <Text style={styles.muted}>Your card will be charged now.</Text>
            <Button
              label="Confirm"
              testID="confirm-pay"
              onPress={() => {
                setConfirming(false);
                pay();
              }}
            />
            <Button label="Cancel" testID="cancel-pay" tone="plain" onPress={() => setConfirming(false)} />
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

function BrokenRender({ broken }: { broken: boolean }) {
  if (broken) throw new Error("Render error: BrokenRender threw");
  return <Text style={styles.muted}>This part of the screen renders normally.</Text>;
}

function Diagnostics({ back }: { back: () => void }) {
  const { captureException, captureMessage, log, recordAction, track } = useTraceway();
  const [lines, setLines] = useState<string[]>([]);
  const [broken, setBroken] = useState(false);
  const say = useCallback(
    (line: string) => setLines((previous) => [line, ...previous].slice(0, 30)),
    [],
  );

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Header title="Diagnostics" onBack={back} />
      <Button
        label="Handled exception"
        testID="diag-exception"
        onPress={() => {
          captureException(new Error("Diagnostics: handled exception"));
          say("captureException sent");
        }}
      />
      <Button
        label="Uncaught error in a timer"
        testID="diag-uncaught"
        tone="danger"
        onPress={() => {
          say("throwing from a timer in 100 ms");
          setTimeout(() => {
            throw new Error("Diagnostics: uncaught error in a timer");
          }, 100);
        }}
      />
      <Button
        label="Unhandled promise rejection"
        testID="diag-rejection"
        tone="danger"
        onPress={() => {
          void Promise.reject(new Error("Diagnostics: unhandled rejection"));
          say("promise rejected with no handler");
        }}
      />
      <Button
        label="Render error in a boundary"
        testID="diag-render"
        tone="danger"
        onPress={() => setBroken(true)}
      />
      <Button
        label="Request (200)"
        testID="diag-fetch-ok"
        tone="plain"
        onPress={() =>
          fetch(`${FIXTURE_URL}/status/200`).then(
            (response) => say(`GET /status/200 answered ${response.status}`),
            (error) => say(`request failed: ${String(error)}`),
          )
        }
      />
      <Button
        label="Request (500)"
        testID="diag-fetch-500"
        tone="plain"
        onPress={() =>
          fetch(`${FIXTURE_URL}/status/500`).then(
            (response) => say(`GET /status/500 answered ${response.status}`),
            (error) => say(`request failed: ${String(error)}`),
          )
        }
      />
      <Button
        label="Message, log line, action and event"
        testID="diag-breadcrumbs"
        tone="plain"
        onPress={() => {
          console.info("Diagnostics: a console line");
          log("Diagnostics: a log() line", "warn", { source: "demo" });
          recordAction("diagnostics", "breadcrumbs_pressed", { at: Date.now() });
          track("diagnostics_event", { screen: "diagnostics" });
          captureMessage("Diagnostics: a message");
          say("message, log line, action and event recorded");
        }}
      />
      <Button
        label="Flush"
        testID="diag-flush"
        tone="plain"
        onPress={() => void flush(5000).then(() => say("flushed"))}
      />
      <TracewayErrorBoundary
        fallback={
          <Text testID="boundary-fallback" style={styles.warning}>
            The boundary caught a render error and reported it.
          </Text>
        }
      >
        <BrokenRender broken={broken} />
      </TracewayErrorBoundary>
      <View style={styles.card}>
        {lines.length === 0 ? <Text style={styles.muted}>Nothing pressed yet.</Text> : null}
        {lines.map((line, index) => (
          <Text key={`${index}-${line}`} style={styles.mono}>
            {line}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

function Shop() {
  const [stack, setStack] = useState<Array<{ screen: Screen; id?: number }>>([
    { screen: "home" },
  ]);
  const current = stack[stack.length - 1]!;
  const reported = useRef<string | null>(null);

  // The app's navigation is a stack of its own; this is all the SDK needs from any navigation library.
  const report = useCallback(
    (entry: { screen: Screen; id?: number }, action: string) => {
      const { path, route } = ROUTES[entry.screen];
      const next = path(entry.id);
      if (reported.current === next) return;
      recordNavigation(next, action, reported.current ?? undefined, route);
      reported.current = next;
    },
    [],
  );

  useEffect(() => {
    report({ screen: "home" }, "push");
    if (extra.e2eRun) setAttribute("e2e.run", extra.e2eRun);
  }, [report]);

  const push = (screen: Screen, id?: number) => {
    const entry = { screen, id };
    setStack((previous) => [...previous, entry]);
    report(entry, "push");
  };
  const pop = () => {
    setStack((previous) => {
      const next = previous.length > 1 ? previous.slice(0, -1) : previous;
      report(next[next.length - 1]!, "pop");
      return next;
    });
  };

  switch (current.screen) {
    case "catalog":
      return <Catalog back={pop} open={(id) => push("product", id)} />;
    case "product":
      return <Product id={current.id ?? 1} back={pop} buy={() => push("checkout")} />;
    case "checkout":
      return <Checkout back={pop} />;
    case "diagnostics":
      return <Diagnostics back={pop} />;
    default:
      return <Home go={push} />;
  }
}

export default function App() {
  return (
    <TracewayProvider
      token={TOKEN || "PLACEHOLDER_TOKEN"}
      baseUrl={extra.tracewayUrl || undefined}
      options={{
        debug: true,
        environment: extra.e2eRun ? "e2e" : "demo",
        recordAllSessions: extra.recordAllSessions === true,
        captureHttpServerErrors: false,
        propagateTraceHeaderCorsUrls: [FIXTURE_URL],
      }}
    >
      <StatusBar barStyle="dark-content" />
      <View style={styles.app}>
        <Shop />
      </View>
    </TracewayProvider>
  );
}

const styles = StyleSheet.create({
  app: { flex: 1, backgroundColor: "#f6f7f9", paddingTop: 48 },
  fill: { flex: 1 },
  padded: { paddingHorizontal: 16 },
  content: { padding: 16, gap: 12 },
  header: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 4 },
  back: { paddingVertical: 6, paddingRight: 8 },
  backLabel: { color: "#2563eb", fontSize: 16 },
  title: { fontSize: 24, fontWeight: "700", color: "#111827" },
  lead: { fontSize: 15, lineHeight: 21, color: "#374151" },
  hero: { width: "100%", height: 140, borderRadius: 12 },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e5e7eb",
    padding: 12,
    gap: 4,
  },
  label: { fontSize: 12, fontWeight: "600", color: "#6b7280", textTransform: "uppercase" },
  mono: { fontFamily: "monospace", fontSize: 12, color: "#111827" },
  muted: { fontSize: 13, color: "#6b7280" },
  warning: { fontSize: 13, color: "#b45309" },
  button: {
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  buttonPlain: { backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#d1d5db" },
  buttonDanger: { backgroundColor: "#dc2626" },
  buttonPressed: { opacity: 0.7 },
  buttonLabel: { color: "#ffffff", fontSize: 16, fontWeight: "600" },
  buttonLabelPlain: { color: "#111827" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e7eb",
    backgroundColor: "#ffffff",
  },
  rowTitle: { fontSize: 16, fontWeight: "600", color: "#111827" },
  thumbnail: { width: 48, height: 48, borderRadius: 8 },
  price: { fontSize: 18, fontWeight: "700", color: "#047857" },
  input: {
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderColor: "#d1d5db",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    color: "#111827",
  },
  blank: { padding: 12, borderRadius: 8, backgroundColor: "#fde68a" },
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  status: { fontSize: 15, fontWeight: "600", color: "#111827" },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  dialog: {
    alignSelf: "stretch",
    backgroundColor: "#ffffff",
    borderRadius: 14,
    padding: 16,
    gap: 12,
  },
});
