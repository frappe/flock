import { AuthorizationError } from "@frappe/finch";
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { MeetingProvider, MeetingSession, useMeeting } from "@frappe/finch-react";
import { Meeting } from "@frappe/finch-react-ui";
import "@frappe/finch-react-ui/style.css";
let activationIdentity: Readonly<{room:string;subject:string}>;
async function freshGrant(_reason?: "reconnect" | "renew", signal?: AbortSignal) {
  const result = await fetch("/join-token", {signal,method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(activationIdentity)});
  if (result.status === 401 || result.status === 403) throw new AuthorizationError("invalid_grant", "Meeting access denied");
  const grant = await result.json();
  if (!result.ok) throw new Error(grant.message);
  return grant;
}
const session = new MeetingSession({iceTransportPolicy: new URLSearchParams(location.search).get("ice") === "relay" ? "relay" : "all", recovery:{freshGrant,recapture:true}});
function App() {
  const { snapshot } = useMeeting();
  const [room, setRoom] = useState("framework-acceptance");
  const [subject, setSubject] = useState<string>(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  async function join() {
    setBusy(true);
    try {
      activationIdentity = Object.freeze({room,subject});
      const grant = await freshGrant();
      await session.join(
        new URL("/signal", location.href.replace(/^http/, "ws")).href,
        grant,
      );
    } catch (e) {
      session.reportError(e);
    } finally {
      setBusy(false);
    }
  }
  return h(
    "main",
    null,
    h("h1", null, "Flock React"),
    h(
      "label",
      null,
      "Room",
      h("input", {
        id: "room",
        value: room,
        onChange: (e) => setRoom(e.currentTarget.value),
      }),
    ),
    h(
      "label",
      null,
      "Subject",
      h("input", {
        id: "subject",
        value: subject,
        onChange: (e) => setSubject(e.currentTarget.value),
      }),
    ),
    h(
      "button",
      {
        id: "join",
        disabled: busy || snapshot.recovery === "recovering" || !["idle", "closed"].includes(snapshot.state),
        onClick: join,
      },
      "Join",
    ),
    h(Meeting),
  );
}
createRoot(document.getElementById("app")!).render(
  h(MeetingProvider, { session }, h(App)),
);
window.addEventListener(
  "pagehide",
  () => void session.leave().catch(session.reportError),
);
Object.assign(window, { finch: session });
