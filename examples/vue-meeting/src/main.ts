import { createApp, defineComponent, h, ref } from "vue";
import { Call, CallError, createCallPlugin, useCall, useCallStatus, type GrantRequest, type JoinGrant } from "@frappe/finch-vue";
import { Meeting } from "@frappe/finch-vue/ui";
import "@frappe/finch-vue/style.css";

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

const valueOf = (event: Event) => (event.target instanceof HTMLInputElement ? event.target.value : "");

const JoinForm = defineComponent(() => {
  const call = useCall(), status = useCallStatus(), room = ref("framework-acceptance"), subject = ref("");
  const join = (event: Event) => {
    event.preventDefault();
    const roomName = room.value, userId = subject.value;
    void call.join({ getGrant: (request) => fetchGrant(roomName, userId, request) });
  };
  return () => h("form", { onSubmit: join }, [
    h("label", ["Room", h("input", { id: "room", value: room.value, onInput: (event: Event) => { room.value = valueOf(event); } })]),
    h("label", ["User", h("input", { id: "subject", value: subject.value, onInput: (event: Event) => { subject.value = valueOf(event); } })]),
    h("button", { id: "join", disabled: status.value !== "idle" && status.value !== "ended" }, "Join"),
  ]);
});

const relay = new URLSearchParams(location.search).get("ice") === "relay" ? "udp" : "auto";
const call = new Call({ relay });
createApp({ render: () => h("main", [h("h1", "Flock Vue"), h(JoinForm), h(Meeting)]) }).use(createCallPlugin(call)).mount("#app");
window.addEventListener("pagehide", () => void call.leave());
Object.assign(window, { call });
