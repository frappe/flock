import { createElement as h, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Call, CallError, CallProvider, useCall, useCallStatus, type GrantRequest, type JoinGrant } from "@frappe/finch-react";
import { Meeting } from "@frappe/finch-react/ui";
import "@frappe/finch-react/style.css";

async function fetchGrant(room: string, subject: string, { clientId, signal }: GrantRequest): Promise<JoinGrant> {
  const response = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, subject: subject || clientId }),
    signal,
  });
  if (response.status === 401 || response.status === 403) throw new CallError("access_denied", "You cannot join this call");
  if (!response.ok) throw new Error(`Grant request failed with ${response.status}`);
  return response.json();
}

function JoinForm() {
  const call = useCall(), status = useCallStatus();
  const [room, setRoom] = useState("framework-acceptance"), [subject, setSubject] = useState("");
  const join = (event: FormEvent) => {
    event.preventDefault();
    void call.join({ getGrant: (request) => fetchGrant(room, subject, request) });
  };
  return h("form", { onSubmit: join },
    h("label", null, "Room", h("input", { id: "room", value: room, onChange: (event) => setRoom(event.currentTarget.value) })),
    h("label", null, "User", h("input", { id: "subject", value: subject, onChange: (event) => setSubject(event.currentTarget.value) })),
    h("button", { id: "join", disabled: status !== "idle" && status !== "ended" }, "Join"));
}

const relay = new URLSearchParams(location.search).get("ice") === "relay" ? "udp" : "auto";
const call = new Call({ relay });
createRoot(document.getElementById("app")!).render(
  h(CallProvider, { call }, h("main", null, h("h1", null, "Flock React"), h(JoinForm), h(Meeting))),
);
window.addEventListener("pagehide", () => void call.leave());
Object.assign(window, { call });
