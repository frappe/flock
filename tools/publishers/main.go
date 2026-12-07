// Replay captured encoded media through independent real ICE/DTLS/SRTP publishers.
// This is a repeatable SFU workload; it does not model browser encoder CPU or sender BWE.
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/gorilla/websocket"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type M = map[string]any

var output sync.Mutex

func emit(v any) { output.Lock(); defer output.Unlock(); json.NewEncoder(os.Stdout).Encode(v) }
func must(e error) {
	if e != nil {
		panic(e)
	}
}
func obj(v any) M      { m, _ := v.(map[string]any); return m }
func list(v any) []any { a, _ := v.([]any); return a }
func str(v any) string {
	if f, ok := v.(float64); ok {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return fmt.Sprint(v)
}

type rpc struct {
	ws      *websocket.Conn
	mu      sync.Mutex
	next    int
	pending map[int]chan M
	err     error
}

func dial(url string) *rpc {
	w, _, e := websocket.DefaultDialer.Dial(url, nil)
	must(e)
	r := &rpc{ws: w, pending: map[int]chan M{}}
	go func() {
		for {
			var m M
			e := w.ReadJSON(&m)
			r.mu.Lock()
			if e != nil {
				r.err = e
				for id, c := range r.pending {
					close(c)
					delete(r.pending, id)
				}
				r.mu.Unlock()
				return
			}
			if id, ok := m["id"].(float64); ok {
				if c := r.pending[int(id)]; c != nil {
					c <- m
					delete(r.pending, int(id))
				}
			}
			r.mu.Unlock()
		}
	}()
	return r
}
func (r *rpc) call(method string, data any) M {
	r.mu.Lock()
	if r.err != nil {
		r.mu.Unlock()
		panic(r.err)
	}
	r.next++
	id := r.next
	c := make(chan M, 1)
	r.pending[id] = c
	e := r.ws.WriteJSON(M{"id": id, "method": method, "data": data})
	r.mu.Unlock()
	must(e)
	select {
	case m, ok := <-c:
		if !ok {
			panic("signaling closed")
		}
		if m["error"] != nil {
			panic(fmt.Sprint(m["error"]))
		}
		return obj(m["result"])
	case <-time.After(35 * time.Second):
		panic(method + " timeout")
	}
}
func grant(base, room, subject string) M {
	body, _ := json.Marshal(M{"room": room, "subject": subject, "actions": []string{"publish_audio", "publish_video", "publish_screen"}})
	c := http.Client{Timeout: 35 * time.Second}
	res, e := c.Post(base+"/grant", "application/json", bytes.NewReader(body))
	must(e)
	defer res.Body.Close()
	var g M
	must(json.NewDecoder(res.Body).Decode(&g))
	if g["token"] == nil {
		panic("grant rejected")
	}
	return g
}
func frames(path string, width, height int) [][]byte {
	f, e := os.Open(path)
	must(e)
	defer f.Close()
	var out [][]byte
	active := width == 0
	for {
		var n uint32
		e := binary.Read(f, binary.BigEndian, &n)
		if e == io.EOF {
			break
		}
		must(e)
		if n == 0 || n > 8<<20 {
			panic("bad frame size")
		}
		b := make([]byte, n)
		_, e = io.ReadFull(f, b)
		must(e)
		if width > 0 && len(b) >= 10 && b[0]&1 == 0 && b[3] == 0x9d && b[4] == 1 && b[5] == 0x2a {
			w := (int(b[6]) | int(b[7])<<8) & 16383
			h := (int(b[8]) | int(b[9])<<8) & 16383
			if w == width && h == height {
				active = true
			} else if active {
				break
			}
		}
		if active {
			out = append(out, b)
		}
	}
	if len(out) == 0 {
		panic(fmt.Sprintf("no %dx%d frames in %s", width, height, path))
	}
	emit(M{"input": path, "frames": len(out), "width": width, "height": height})
	return out
}

type source struct {
	kind, source   string
	tracks         []*webrtc.TrackLocalStaticRTP
	sender         *webrtc.RTPSender
	frames         [][][]byte
	fps            int
	id             string
	levelID        uint8
	publisher      int
	packets, bytes atomic.Uint64
	speaking       atomic.Bool
	keyframe       atomic.Bool
	layerFrames    [3]atomic.Uint64
	layerPackets   [3]atomic.Uint64
	layerBytes     [3]atomic.Uint64
}

func track(kind, id, stream, rid string) *webrtc.TrackLocalStaticRTP {
	codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
	if kind == "audio" {
		codec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
	}
	t, e := webrtc.NewTrackLocalStaticRTP(codec, id, stream, webrtc.WithRTPStreamID(rid))
	must(e)
	return t
}
func makeSource(pc *webrtc.PeerConnection, kind, name string, i int, streams [][][]byte, fps int) *source {
	s := &source{kind: kind, source: name, frames: streams, fps: fps, publisher: i}
	for j := range streams {
		rid := ""
		if len(streams) > 1 {
			rid = []string{"q", "h", "f"}[j]
		}
		t := track(kind, name, "publisher-"+strconv.Itoa(i), rid)
		if j == 0 {
			sender, e := pc.AddTrack(t)
			must(e)
			s.sender = sender
			go func() {
				for {
					packets, _, e := sender.ReadRTCP()
					if e != nil {
						return
					}
					for _, p := range packets {
						switch p.(type) {
						case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
							s.keyframe.Store(true)
						}
					}
				}

			}()
		} else {
			must(s.sender.AddEncoding(t))
		}
		s.tracks = append(s.tracks, t)
	}
	for _, rid := range []string{"h", "f"} {
		if len(s.tracks) > 1 {
			go func(rid string) {
				for {
					packets, _, e := s.sender.ReadSimulcastRTCP(rid)
					if e != nil {
						return
					}
					for _, p := range packets {
						switch p.(type) {
						case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
							s.keyframe.Store(true)
						}
					}
				}
			}(rid)
		}
	}
	return s
}
func publisher(api *webrtc.API, base, room string, i, screenPublishers int, camera [][][]byte, audio, screen [][]byte, stop <-chan struct{}) ([]*source, *rpc, *webrtc.PeerConnection) {
	subject := "replay-" + strconv.Itoa(i)
	r := dial("ws" + strings.TrimPrefix(base, "http") + "/signal")
	g := grant(base, room, subject)
	g["protocol"] = 1
	r.call("join", g)
	t := r.call("createTransport", M{"direction": "send"})
	pc, e := api.NewPeerConnection(webrtc.Configuration{})
	must(e)
	sources := []*source{}
	if i < 8 {
		sources = append(sources, makeSource(pc, "audio", "mic", i, [][][]byte{audio}, 50))
	}
	sources = append(sources, makeSource(pc, "video", "camera", i, camera, 30))
	if i < screenPublishers {
		sources = append(sources, makeSource(pc, "video", "screen", i, [][][]byte{screen}, 15))
	}
	offer, e := pc.CreateOffer(nil)
	must(e)
	must(pc.SetLocalDescription(offer))
	fingerprint := ""
	var sections [][]string
	for _, line := range strings.Split(offer.SDP, "\r\n") {
		if strings.HasPrefix(line, "a=fingerprint:sha-256 ") {
			fingerprint = strings.TrimPrefix(line, "a=fingerprint:sha-256 ")
		}
		if strings.HasPrefix(line, "m=") {
			sections = append(sections, []string{})
		}
		if len(sections) > 0 {
			sections[len(sections)-1] = append(sections[len(sections)-1], line)
		}
	}
	r.call("connectTransport", M{"transportId": t["id"], "dtlsParameters": M{"role": "client", "fingerprints": []any{M{"algorithm": "sha-256", "value": fingerprint}}}})
	ice := obj(t["iceParameters"])
	fp := obj(list(obj(t["dtlsParameters"])["fingerprints"])[0])
	mids := []string{}
	for j := range sources {
		mids = append(mids, strconv.Itoa(j))
	}
	answer := []string{"v=0", "o=- 0 0 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=ice-lite", "a=group:BUNDLE " + strings.Join(mids, " ")}
	headers := make([][]any, len(sources))
	for j, s := range sources {
		pt, codec := "96", "VP8/90000"
		if s.kind == "audio" {
			pt, codec = "111", "opus/48000/2"
		}
		answer = append(answer, "m="+s.kind+" 9 UDP/TLS/RTP/SAVPF "+pt, "c=IN IP4 0.0.0.0", "a=mid:"+strconv.Itoa(j), "a=recvonly", "a=rtcp-mux", "a=ice-ufrag:"+str(ice["usernameFragment"]), "a=ice-pwd:"+str(ice["password"]), "a=fingerprint:"+str(fp["algorithm"])+" "+str(fp["value"]), "a=setup:passive", "a=rtpmap:"+pt+" "+codec)
		if s.kind == "video" {
			answer = append(answer, "a=rtcp-fb:96 nack", "a=rtcp-fb:96 nack pli")
		}
		for _, line := range sections[j] {
			if strings.HasPrefix(line, "a=extmap:") {
				answer = append(answer, line)
				parts := strings.Fields(line)
				id, _ := strconv.Atoi(strings.Split(strings.TrimPrefix(parts[0], "a=extmap:"), "/")[0])
				headers[j] = append(headers[j], M{"uri": parts[1], "id": id, "encrypt": false})
				if strings.Contains(parts[1], "ssrc-audio-level") {
					s.levelID = uint8(id)
				}
			}
		}
		if len(s.tracks) > 1 {
			for _, rid := range []string{"q", "h", "f"} {
				answer = append(answer, "a=rid:"+rid+" recv")
			}
			answer = append(answer, "a=simulcast:recv q;h;f")
		}
		for _, v := range list(t["iceCandidates"]) {
			c := obj(v)
			answer = append(answer, fmt.Sprintf("a=candidate:%v 1 %v %v %v %v typ host", c["foundation"], c["protocol"], str(c["priority"]), c["ip"], str(c["port"])))
		}
		answer = append(answer, "a=end-of-candidates")
	}
	must(pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: strings.Join(answer, "\r\n") + "\r\n"}))
	for j, s := range sources {
		s.speaking.Store(i < 3)
		params := s.sender.GetParameters()
		encodings := []any{}
		for _, enc := range params.Encodings {
			item := M{"ssrc": uint32(enc.SSRC)}
			if s.kind == "video" {
				item["scalabilityMode"] = "L1T1"
			}
			if enc.RID != "" {
				item["rid"] = enc.RID
			}
			encodings = append(encodings, item)
		}
		codec := M{"mimeType": "video/VP8", "payloadType": 96, "clockRate": 90000, "rtcpFeedback": []any{M{"type": "nack"}, M{"type": "nack", "parameter": "pli"}}}
		if s.kind == "audio" {
			codec = M{"mimeType": "audio/opus", "payloadType": 111, "clockRate": 48000, "channels": 2}
		}
		result := r.call("produce", M{"transportId": t["id"], "kind": s.kind, "source": s.source, "rtpParameters": M{"mid": strconv.Itoa(j), "codecs": []any{codec}, "encodings": encodings, "headerExtensions": headers[j], "rtcp": M{"cname": "replay-" + strconv.Itoa(i)}}})
		s.id = str(result["id"])
		go s.send(stop)
	}
	go func() {
		ticker := time.NewTicker(120 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				// A transient grant-mint failure must not kill all publishers:
				// retry with backoff, then skip this renewal round loudly.
				var fresh M
				renewed := false
				for attempt := 0; attempt < 8; attempt++ {
					if attempt > 0 {
						time.Sleep(time.Duration(attempt*attempt) * time.Second)
					}
					func() {
						defer func() { _ = recover() }()
						fresh = grant(base, room, subject)
						renewed = fresh != nil
					}()
					if renewed {
						break
					}
				}
				if !renewed {
					emit(M{"publisherRenewFailed": i, "at": time.Now().UnixMilli()})
					continue
				}
				r.call("renew", fresh)
				emit(M{"publisherRenewed": i, "at": time.Now().UnixMilli()})
			}
		}
	}()
	emit(M{"publisherAdmitted": i, "sources": len(sources), "at": time.Now().UnixMilli()})
	return sources, r, pc
}
func (s *source) send(stop <-chan struct{}) {
	packets := make([]rtp.Packetizer, len(s.tracks))
	for i := range packets {
		pt, clock := uint8(96), uint32(90000)
		var payloader rtp.Payloader = &codecs.VP8Payloader{EnablePictureID: true}
		if s.kind == "audio" {
			pt, clock = 111, 48000
			payloader = &codecs.OpusPayloader{}
		}
		packets[i] = rtp.NewPacketizer(1200, pt, 0, payloader, rtp.NewRandomSequencer(), clock)
	}
	ticker := time.NewTicker(time.Second / time.Duration(s.fps))
	defer ticker.Stop()
	frame := 0
	lastKeyframe := time.Time{}
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if s.keyframe.Load() && time.Since(lastKeyframe) > 500*time.Millisecond {
				s.keyframe.Store(false)
				frame = 0
				lastKeyframe = time.Now()
			}
			for i, t := range s.tracks {
				b := s.frames[i][frame%len(s.frames[i])]
				if s.kind == "audio" && !s.speaking.Load() {
					b = []byte{0xf8, 0xff, 0xfe}
				}
				clock := uint32(90000 / s.fps)
				if s.kind == "audio" {
					clock = 48000 / uint32(s.fps)
				}
				for _, p := range packets[i].Packetize(b, clock) {
					if s.kind == "audio" && s.levelID > 0 {
						level := byte(10)
						if !s.speaking.Load() {
							level = 127
						}
						must(p.SetExtension(s.levelID, []byte{level}))
					}
					if e := t.WriteRTP(p); e != nil {
						return
					}
					s.packets.Add(1)
					s.bytes.Add(uint64(len(p.Payload)))
					s.layerPackets[i].Add(1)
					s.layerBytes[i].Add(uint64(len(p.Payload)))
				}
				s.layerFrames[i].Add(1)
			}
			frame++
		}
	}
}
func main() {
	base := flag.String("url", "http://127.0.0.1:7898", "grant/signaling endpoint")
	room := flag.String("room", "", "room")
	n := flag.Int("n", 49, "publishers")
	screenPublishers := flag.Int("screen-publishers", 2, "number of publishers sharing a screen (up to n)")
	q := flag.String("q", "", "320x180 frame file")
	h := flag.String("h", "", "640x360 frame file")
	f := flag.String("f", "", "1280x720 frame file")
	screenFile := flag.String("screen", "", "1920x1080 frame file")
	audioFile := flag.String("audio", "", "Opus frame file")
	hold := flag.Duration("hold", 10*time.Minute, "maximum publisher lifetime")
	flag.Parse()
	if *screenPublishers < 0 {
		panic("screen-publishers must be nonnegative")
	}
	if *n < 1 || *n > 49 || *room == "" {
		panic("require room and 1..49 publishers")
	}
	camera := [][][]byte{frames(*q, 320, 180), frames(*h, 640, 360), frames(*f, 1280, 720)}
	screen, audio := frames(*screenFile, 1920, 1080), frames(*audioFile, 0, 0)
	me := &webrtc.MediaEngine{}
	must(me.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000, RTCPFeedback: []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}}}, PayloadType: 96}, webrtc.RTPCodecTypeVideo))
	must(me.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, PayloadType: 111}, webrtc.RTPCodecTypeAudio))
	must(webrtc.ConfigureSimulcastExtensionHeaders(me))
	must(me.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: "urn:ietf:params:rtp-hdrext:ssrc-audio-level"}, webrtc.RTPCodecTypeAudio))
	ir := &interceptor.Registry{}
	must(webrtc.RegisterDefaultInterceptors(me, ir))
	se := webrtc.SettingEngine{}
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	api := webrtc.NewAPI(webrtc.WithMediaEngine(me), webrtc.WithSettingEngine(se), webrtc.WithInterceptorRegistry(ir))
	stop := make(chan struct{})
	var all []*source
	var clients []*rpc
	var pcs []*webrtc.PeerConnection
	defer func() {
		close(stop)
		for _, r := range clients {
			r.ws.Close()
		}
		for _, p := range pcs {
			p.Close()
		}
	}()
	for i := 0; i < *n; i++ {
		sources, r, p := publisher(api, *base, *room, i, *screenPublishers, camera, audio, screen, stop)
		all = append(all, sources...)
		clients = append(clients, r)
		pcs = append(pcs, p)
	}
	emit(M{"publishersReady": *n, "sources": len(all), "at": time.Now().UnixMilli()})
	go func() {
		decoder := json.NewDecoder(os.Stdin)
		for {
			var c struct {
				Speaker int
				Active  bool
			}
			if e := decoder.Decode(&c); e != nil {
				return
			}
			for _, s := range all {
				if s.kind == "audio" && s.publisher == c.Speaker {
					s.speaking.Store(c.Active)
				}
			}
			emit(M{"speakerChange": c, "at": time.Now().UnixMilli()})
		}
	}()

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	end := time.NewTimer(*hold)
	defer end.Stop()
	for {
		select {
		case <-end.C:
			return
		case <-ticker.C:
			ingress := map[string]any{}
			for _, client := range clients {
				evidence := client.call("mediaEvidence", M{"detail": "health"})
				for _, raw := range list(evidence["producers"]) {
					p := obj(raw)
					ingress[str(p["id"])] = p["stats"]
				}
			}
			rows := []M{}
			for _, s := range all {
				rows = append(rows, M{"publisher": s.publisher, "id": s.id, "kind": s.kind, "source": s.source, "packets": s.packets.Load(), "bytes": s.bytes.Load(), "state": pcs[s.publisher].ConnectionState().String(), "ingress": ingress[s.id], "layerFrames": []uint64{s.layerFrames[0].Load(), s.layerFrames[1].Load(), s.layerFrames[2].Load()}, "layerBytes": []uint64{s.layerBytes[0].Load(), s.layerBytes[1].Load(), s.layerBytes[2].Load()}})
			}
			emit(M{"nativePublisherStats": rows, "at": time.Now().UnixMilli()})
		}
	}
}
