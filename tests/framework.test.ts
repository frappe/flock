import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";
import { act, create } from "react-test-renderer";
import * as vue from "vue";
import { renderToString as renderVue } from "@vue/server-renderer";
import { Call, ME, type CallSnapshot, type MicActions, type MicState, type Participant } from "@frappe/finch";
import * as finchReact from "@frappe/finch-react";
import * as reactUi from "@frappe/finch-react/ui";
import * as finchVue from "@frappe/finch-vue";
import * as vueUi from "@frappe/finch-vue/ui";
import { fakeElement, message, setup, shown } from "./fixtures/call.js";
import { FakeTrack } from "./fixtures/fake-gateway.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const timeout = 10_000;
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

interface Node { type: string; props: Record<string, any>; children: (Node | string)[] }
type VueNode = { type: string; props: Record<string, any>; children: VueNode[]; parent?: VueNode; text?: string; video?: Video };
type Video = ReturnType<typeof fakeElement>;
interface View { tree(): Node[]; videos: Video[]; settle(work?: () => unknown): Promise<void>; unmount(): Promise<void> }

const element = (type: string): VueNode => {
  const base = { type, props: {}, children: [] };
  if (type !== "video") return base;
  const video = fakeElement();
  return Object.assign(video, base, { video });
};
const text = (value: string): VueNode => ({ type: "#text", props: {}, children: [], text: value });
const detach = (node: VueNode) => { if (node.parent) node.parent.children = node.parent.children.filter((child) => child !== node); };
const renderer = vue.createRenderer<VueNode, VueNode>({
  createElement: element,
  createText: text,
  createComment: () => text(""),
  setText: (node, value) => { node.text = value; },
  setElementText: (node, value) => { node.children = [Object.assign(text(value), { parent: node })]; },
  parentNode: (node) => node.parent ?? null,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  insert(node, parent, anchor) {
    detach(node);
    node.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node);
  },
  remove: detach,
  patchProp: (node, name, _previous, next) => { if (next === undefined || next === null) delete node.props[name]; else node.props[name] = next; },
});
const plain = (node: VueNode): (Node | string)[] =>
  node.type === "#text" ? (node.text ? [node.text] : []) : [{ type: node.type, props: node.props, children: node.children.flatMap(plain) }];
const isNode = (node: Node | string): node is Node => typeof node !== "string";
const all = (nodes: (Node | string)[]): Node[] => nodes.filter(isNode).flatMap((node) => [node, ...all(node.children ?? [])]);
const textOf = (node: Node | string): string => (isNode(node) ? (node.children ?? []).map(textOf).join("") : node);

async function reactView(call: Call, body: React.ReactNode): Promise<View> {
  const videos: Video[] = [];
  let root!: ReturnType<typeof create>;
  await act(async () => {
    root = create(React.createElement(finchReact.CallProvider, { call }, body), {
      createNodeMock: ({ type }) => { if (type !== "video") return null; const video = fakeElement(); videos.push(video); return video; },
    });
  });
  return {
    videos,
    tree: () => { const nodes: any = [root.toJSON() ?? []].flat(); return all(nodes); },
    settle: (work) => act(async () => { await work?.(); await tick(); }),
    unmount: async () => { await act(async () => root.unmount()); await tick(); },
  };
}

async function vueView(call: Call, body: () => vue.VNodeChild): Promise<View> {
  const root = element("root"), app = renderer.createApp({ render: body });
  app.config.warnHandler = (warning) => { throw new Error(warning); };
  app.use(finchVue.createCallPlugin(call)).mount(root);
  await tick();
  const videosIn = (node: VueNode): Video[] => [...(node.video ? [node.video] : []), ...node.children.flatMap(videosIn)];
  return {
    get videos() { return videosIn(root); },
    tree: () => all(root.children.flatMap(plain)),
    settle: async (work) => { await work?.(); await tick(); await vue.nextTick(); },
    unmount: async () => { app.unmount(); await tick(); },
  };
}

const parts = {
  CallNotice: [reactUi.CallNotice, vueUi.CallNotice],
  ChatPanel: [reactUi.ChatPanel, vueUi.ChatPanel],
  Meeting: [reactUi.Meeting, vueUi.Meeting],
  ParticipantGrid: [reactUi.ParticipantGrid, vueUi.ParticipantGrid],
  Toolbar: [reactUi.Toolbar, vueUi.Toolbar],
} as const;
type Mount = (call: Call, part: keyof typeof parts, props?: Record<string, unknown>) => Promise<View>;
const mountReact: Mount = (call, part, props) => reactView(call, React.createElement<any>(parts[part][0], props));
const mountVue: Mount = (call, part, props) => vueView(call, () => vue.h(parts[part][1] as vue.Component, props));

const inputEvent = (value: string) => ({ target: { value }, preventDefault() {} });
const change = (node: Node, value: string) => (node.props.onChange ?? node.props.onInput)(inputEvent(value));
const byText = (view: View, label: string) => view.tree().filter((node) => node.type === "button" && textOf(node) === label);
const press = (view: View, label: string) => {
  const [button, ...others] = byText(view, label);
  assert.ok(button && !others.length && !button.props.disabled, `One enabled button named ${label}`);
  return view.settle(() => button.props.onClick());
};
const tiles = (view: View) => view.tree().filter((node) => node.type === "article").map((node) => node.props["aria-label"]);

for (const [name, mount] of [["React", mountReact], ["Vue", mountVue]] as const) {
  test(`${name}: Meeting shows people, and its buttons act on the call`, { timeout }, async (t) => {
    const { call, join, until, people } = await setup(t);
    people.reverse();
    const view = await mount(call, "Meeting", { strings: { leave: "Hang up" } });
    assert.deepEqual([tiles(view), byText(view, "Hang up")[0]?.props.disabled, byText(view, "Share screen")[0]?.props.disabled], [[], true, true]);
    await press(view, "Start video");
    assert.equal(view.tree().filter((node) => "data-finch-preview" in node.props).length, 1);
    await view.settle(() => join());
    assert.deepEqual(tiles(view), ["You", "bob"]);
    assert.equal(view.tree().filter((node) => "data-finch-preview" in node.props).length, 0);
    await press(view, "Unmute");
    assert.equal(call.snapshot.mic.muted, false);
    await press(view, "Mute");
    assert.deepEqual([call.snapshot.mic.muted, call.snapshot.mic.enabled], [true, true]);
    await press(view, "Share screen");
    await view.settle(() => until(() => call.snapshot.screen.enabled));
    assert.deepEqual(tiles(view), ["Screen: You", "You", "bob"]);
    await press(view, "Stop sharing");
    await press(view, "Hang up");
    assert.deepEqual([call.snapshot.status, tiles(view)], ["ended", []]);
    await view.unmount();
  });

  test(`${name}: buttons the grant does not allow are hidden`, { timeout }, async (t) => {
    const { call, join } = await setup(t, { join: { actions: ["publish_audio"] } });
    const view = await mount(call, "Toolbar");
    await view.settle(() => join());
    assert.deepEqual(view.tree().filter((node) => node.type === "button").map(textOf), ["Unmute", "Leave"]);
    await view.unmount();
  });

  test(`${name}: a notice explains an error until it is dismissed, and why a call ended`, { timeout }, async (t) => {
    const { call, join, media, gateway, until } = await setup(t);
    const view = await mount(call, "CallNotice");
    const alerts = () => view.tree().filter((node) => node.props.role === "alert").map(textOf);
    await view.settle(() => join());
    media.denied.add("video");
    await view.settle(() => call.camera.enable().catch(() => {}));
    assert.deepEqual(alerts(), ["The browser blocked access. Allow it in the site settings."]);
    await press(view, "Dismiss");
    assert.deepEqual([alerts(), call.snapshot.error], [[], undefined]);
    gateway.send("authorityClosed", { reason: "remove_participant" });
    await view.settle(() => until(() => call.snapshot.status === "ended"));
    assert.deepEqual(alerts(), ["You were removed from the call."]);
    await view.unmount();
  });

  test(`${name}: a video follows the track and is released on unmount`, { timeout }, async (t) => {
    const { call, join, engine } = await setup(t, { join: { producers: [{ id: "p-cam", kind: "video", source: "camera", connection: "c-bob" }] } });
    const view = await mount(call, "ParticipantGrid");
    await view.settle(() => join());
    const [video] = view.videos;
    assert.ok(video && view.videos.length === 1 && shown(video) === undefined);
    const track = new FakeTrack("video");
    await view.settle(() => engine.onTrack(track, "p-cam", "c-bob"));
    assert.deepEqual([shown(video), view.videos.length], [track, 1]);
    await view.unmount();
    assert.equal(shown(video), undefined);
  });

  test(`${name}: chat sends once while pending, keeps the next draft and marks messages read`, { timeout }, async (t) => {
    const { call, join, gateway, until } = await setup(t, {
      reply: (method, data) => method === "sendChat" ? message(data.text, "alice") : undefined,
    });
    const view = await mount(call, "ChatPanel");
    await view.settle(() => join());
    await view.settle(() => gateway.send("chat", message("hi", "bob")));
    await until(() => call.snapshot.chat.unreadCount === 0);
    assert.ok(view.tree().some((node) => node.type === "li" && textOf(node).startsWith("bob hi")));
    const input = () => view.tree().find((node) => node.type === "input")!;
    const form = () => view.tree().find((node) => node.type === "form")!;
    gateway.held.add("sendChat");
    await view.settle(() => change(input(), "first"));
    await view.settle(() => { form().props.onSubmit(inputEvent("")); form().props.onSubmit(inputEvent("")); });
    assert.deepEqual([gateway.count("sendChat"), byText(view, "Send")[0]?.props.disabled], [1, true]);
    await view.settle(() => change(input(), "next"));
    assert.equal(input().props.value, "next");
    await view.unmount();
  });

  test(`${name}: a host can lower other hands, pin a message and create a poll`, { timeout }, async (t) => {
    const { call, join, gateway } = await setup(t);
    const view = await mount(call, "Meeting");
    await view.settle(() => join());
    await view.settle(() => gateway.send("hands", [{ connection: "c-bob", subject: "bob", endpoint: "e", time: 1, order: 1 }]));
    await view.settle(() => gateway.send("chat", message("hi", "bob")));
    await press(view, "People (2)");
    await press(view, "Lower hand");
    assert.equal(gateway.requests.at(-1)?.data.connection, "c-bob");
    await press(view, "Chat (1)");
    await press(view, "Pin");
    assert.equal(gateway.requests.at(-1)?.method, "pinChat");
    await press(view, "Polls");
    await view.settle(() => change(view.tree().find((node) => node.props["aria-label"] === "Question")!, "Lunch?"));
    await view.settle(() => change(view.tree().find((node) => node.type === "textarea")!, "Yes\n\nNo"));
    await view.settle(() => view.tree().find((node) => node.type === "form")!.props.onSubmit(inputEvent("")));
    assert.deepEqual(gateway.requests.findLast(({ method }) => method === "createPoll")?.data, { question: "Lunch?", options: ["Yes", "No"] });
    await view.unmount();
  });

  test(`${name}: unmounting leaves the call`, { timeout }, async (t) => {
    const { call, join } = await setup(t);
    const view = await mount(call, "Toolbar");
    await view.settle(() => join());
    await view.unmount();
    assert.deepEqual([call.snapshot.status, call.snapshot.endReason], ["ended", "left"]);
  });
}

test("React: hooks re-render only for their own part and keep their actions", { timeout }, async (t) => {
  const { call, join, gateway } = await setup(t);
  const renders = { mic: 0, people: 0 };
  let mic!: MicState & MicActions, found: Participant | undefined, choose!: (id: string) => void;
  const Mic = () => { renders.mic++; mic = finchReact.useMic(); return null; };
  const People = () => {
    const [id, setId] = React.useState("c-bob");
    renders.people++;
    choose = setId;
    found = finchReact.useParticipant(id);
    return null;
  };
  const view = await reactView(call, [React.createElement(Mic, { key: 1 }), React.createElement(People, { key: 2 })]);
  await view.settle(() => join());
  const before = { ...renders }, { toggleMute } = mic;
  assert.equal(found?.userId, "bob");
  await view.settle(() => gateway.send("chat", message("hi", "bob")));
  assert.deepEqual(renders, before);
  await view.settle(() => mic.toggleMute());
  assert.deepEqual([mic.muted, mic.toggleMute === toggleMute, renders.mic > before.mic], [false, true, true]);
  await view.settle(() => choose("me"));
  assert.equal(found?.userId, "alice");
  await view.unmount();
});

test("React: a selector may return a new object each time, and StrictMode or leaveOnUnmount=false keep the call", { timeout }, async (t) => {
  const { call, join } = await setup(t);
  let names: string[] = [];
  const same = (previous: string[], next: string[]) => previous.join() === next.join();
  const Names = () => { names = finchReact.useCallSelector((snapshot: CallSnapshot) => snapshot.participants.map((person) => person.name), same); return null; };
  const render = async (strict: boolean, leaveOnUnmount: boolean) => {
    let root!: ReturnType<typeof create>;
    await act(async () => {
      root = create(React.createElement(strict ? React.StrictMode : React.Fragment, null,
        React.createElement(finchReact.CallProvider, { call, leaveOnUnmount }, React.createElement(Names))));
    });
    return async () => { await act(async () => root.unmount()); await tick(); };
  };
  const leave = await render(true, true);
  await act(async () => { await join(); await tick(); });
  assert.deepEqual([names, call.snapshot.status], [["Alice", "bob"], "joined"]);
  await leave();
  assert.equal(call.snapshot.status, "ended");
  await act(async () => { await join(); });
  const keep = await render(false, false);
  await keep();
  assert.equal(call.snapshot.status, "joined");
});

test("Vue: provideCall works in the same component, and hooks return reactive objects", { timeout }, async (t) => {
  const { call, join } = await setup(t);
  const muted: boolean[] = [], target = vue.ref("c-bob");
  let mic!: MicState & MicActions, person!: vue.ComputedRef<Participant | undefined>, connection!: { quality: string };
  const app = renderer.createApp({
    setup() {
      assert.equal(finchVue.provideCall(call), finchVue.useCall());
      mic = finchVue.useMic();
      connection = finchVue.useConnection();
      person = finchVue.useParticipant(target);
      vue.watch(() => mic.muted, (value) => muted.push(value), { flush: "sync" });
      return () => null;
    },
  });
  app.mount(element("root"));
  await join();
  await mic.toggleMute();
  await tick();
  assert.deepEqual([muted, mic.enabled, mic.track === call.snapshot.mic.track, connection.quality], [[false], true, true, call.snapshot.connection.quality]);
  assert.equal(person.value?.userId, "bob");
  target.value = "me";
  assert.equal(person.value?.userId, "alice");
  const { muted: ref } = vue.toRefs(mic);
  await mic.mute();
  await tick();
  assert.equal(ref.value, true);
  app.unmount();
  await tick();
  assert.equal(call.snapshot.status, "ended");
});

test("Vue: useVideo moves to another participant or element", { timeout }, async (t) => {
  const { call, join } = await setup(t);
  const target = vue.shallowRef<HTMLVideoElement | null>(null), person = vue.ref<string | typeof ME>("c-bob");
  const first = fakeElement(), second = fakeElement();
  const app = renderer.createApp({ setup() { finchVue.provideCall(call); finchVue.useVideo(target, () => person.value); return () => null; } });
  app.mount(element("root"));
  await join({ camera: true });
  await call.camera.enable();
  target.value = first as never;
  await tick();
  assert.equal(shown(first), undefined);
  person.value = ME;
  await tick();
  assert.equal(shown(first), call.snapshot.camera.track);
  target.value = second as never;
  await tick();
  assert.deepEqual([shown(first), shown(second)], [undefined, call.snapshot.camera.track]);
  app.unmount();
});

test("React and Vue render on the server, with a custom layout in place of the default", async () => {
  const { CallProvider } = finchReact;
  const react = (...children: React.ReactNode[]) => renderToString(React.createElement(CallProvider, null, React.createElement(reactUi.Meeting, null, ...children)));
  const vueHtml = (children?: () => vue.VNode[]) => renderVue(vue.createSSRApp({ render: () => vue.h(vueUi.Meeting, null, children && { default: children }) }).use(finchVue.createCallPlugin()));
  for (const html of [react(), await vueHtml()]) assert.match(html, /data-finch-meeting="idle".*Call controls.*Unmute.*Devices/s);
  for (const html of [react(React.createElement(reactUi.LeaveButton)), await vueHtml(() => [vue.h(vueUi.LeaveButton)])]) {
    assert.match(html, /Leave/);
    assert.doesNotMatch(html, /Unmute/);
  }
});

test("hooks explain a missing provider", () => {
  const Probe = () => { finchReact.useCall(); return null; };
  assert.throws(() => renderToString(React.createElement(Probe)), /CallProvider/);
});
