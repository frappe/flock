// Receive-only Flock wire client. No browser, media server, or fake RTP path.
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"hash/crc32"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"flock/receivers/internal/samplebuilder"
	"github.com/gorilla/websocket"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
)

type M = map[string]any

func obj(v any) M {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return M{}
}
func str(v any) string {
	if f, ok := v.(float64); ok {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return fmt.Sprint(v)
}
func list(v any) []any { a, _ := v.([]any); return a }

var captureDirectory string
var sessions sync.Map
var captureClosers sync.Map

// PeerConnection.Close does not join application OnTrack callbacks. Drain them
// before main exits so a frame length cannot outlive its payload write.
func closeReceiver(pc *webrtc.PeerConnection) {
	if stop, ok := captureClosers.LoadAndDelete(pc); ok {
		stop.(func())()
	} else {
		pc.Close()
	}
}

type dynamicSession struct{ add func(any) (*health, error) }

var output sync.Mutex

func emit(v any) { output.Lock(); defer output.Unlock(); json.NewEncoder(os.Stdout).Encode(v) }

type signal struct {
	receiver  int
	ws        *websocket.Conn
	id        int
	durations M
	once      sync.Once
	mutex     sync.Mutex
	pending   map[int]chan M
	events    chan M
	err       error
}

func (s *signal) read() {
	for {
		var m M
		e := s.ws.ReadJSON(&m)
		s.mutex.Lock()
		if e != nil {
			s.err = e
			for id, c := range s.pending {
				close(c)
				delete(s.pending, id)
			}
			s.mutex.Unlock()
			return
		}
		if id, ok := m["id"].(float64); ok {
			if c := s.pending[int(id)]; c != nil {
				c <- m
				delete(s.pending, int(id))
			}
		}
		s.mutex.Unlock()
		if m["event"] == "consumerLayers" {
			emit(M{"receiver": s.receiver, "consumerLayers": m["data"]})
		}
		if m["event"] == "receiverPolicy" || m["event"] == "receiverEvicted" || m["event"] == "sharedStage" {
			s.events <- m
		}
	}
}
func (s *signal) call(method string, data any) (M, error) {
	s.once.Do(func() { s.pending = map[int]chan M{}; s.events = make(chan M, 256); go s.read() })
	started := time.Now()
	s.mutex.Lock()
	if s.err != nil {
		s.mutex.Unlock()
		return nil, s.err
	}
	s.id++
	id := s.id
	c := make(chan M, 1)
	s.pending[id] = c
	e := s.ws.WriteJSON(M{"id": id, "method": method, "data": data})
	s.mutex.Unlock()
	if e != nil {
		return nil, e
	}
	select {
	case m, ok := <-c:
		if !ok {
			return nil, fmt.Errorf("signaling closed")
		}
		s.mutex.Lock()
		s.durations[method+"Ms"] = float64(time.Since(started).Microseconds()) / 1000
		s.mutex.Unlock()
		if m["error"] != nil {
			return nil, fmt.Errorf("%s: %v", method, m["error"])
		}
		return obj(m["result"]), nil
	case <-time.After(35 * time.Second):
		return nil, fmt.Errorf("%s timeout", method)
	}
}

type layerProgress struct {
	Packets          uint64 `json:"packets"`
	TimestampChanges uint64 `json:"timestampChanges"`
	lastTS           uint32
}
type resolutionProgress struct {
	CompleteFrames uint64  `json:"completeFrames"`
	HoldFrames     uint64  `json:"holdFrames"`
	HoldFps        float64 `json:"holdFps"`
	baseline       uint64
}

const transportCCURI = "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01"

// The Worker uses these wire identifiers for bandwidth-estimation probes.
const (
	probationMID         = "probator"
	probationSSRC        = 1234
	probationPayloadType = 127
)

var feedbackCounters sync.Map

type feedbackFactory struct{}
type feedbackObserver struct {
	interceptor.NoOp
	emitted atomic.Uint64
}

func (feedbackFactory) NewInterceptor(id string) (interceptor.Interceptor, error) {
	f := &feedbackObserver{}
	feedbackCounters.Store(id, f)
	return f, nil
}
func (f *feedbackObserver) BindRTCPWriter(next interceptor.RTCPWriter) interceptor.RTCPWriter {
	return interceptor.RTCPWriterFunc(func(packets []rtcp.Packet, a interceptor.Attributes) (int, error) {
		n, e := next.Write(packets, a)
		if e == nil && n > 0 {
			for _, p := range packets {
				if _, ok := p.(*rtcp.TransportLayerCC); ok {
					f.emitted.Add(1)
				}
			}
		}
		return n, e
	})
}

type health struct {
	sync.Mutex
	feedback            *feedbackObserver
	twccID              uint8
	TWCCNegotiated      bool   `json:"twccNegotiated"`
	TWCCPackets         uint64 `json:"twccPackets"`
	TWCCFeedbackEmitted uint64 `json:"twccFeedbackEmitted"`
	pc                  *webrtc.PeerConnection
	ConnectionState     string                         `json:"connectionState"`
	ICEState            string                         `json:"iceState"`
	Temporal            map[uint8]*layerProgress       `json:"temporalLayers"`
	Resolutions         map[string]*resolutionProgress `json:"resolutions"`
	Receiver            int                            `json:"receiver"`
	HoldPackets         uint64                         `json:"holdPackets"`
	HoldFrames          uint64                         `json:"holdFrames"`
	HoldFps             float64                        `json:"holdFps"`
	HoldBytes           uint64                         `json:"holdBytes"`
	basePackets         uint64
	baseFrames          uint64
	baseBytes           uint64
	Kind                string  `json:"kind"`
	Producer            string  `json:"producer"`
	Packets             uint64  `json:"packets"`
	Bytes               uint64  `json:"bytes"`
	PayloadChanges      uint64  `json:"payloadChanges"`
	TimestampChanges    uint64  `json:"timestampChanges"`
	SequenceGaps        uint64  `json:"sequenceGaps"`
	Frames              uint64  `json:"completeFrames"`
	Keyframes           uint64  `json:"keyframes"`
	Width               int     `json:"width"`
	Height              int     `json:"height"`
	FirstMs             float64 `json:"firstMs"`
	FirstAt             int64   `json:"firstAt"`
	SSRC                uint32  `json:"ssrc"`
	Expected            bool    `json:"expected"`
	Dynamic             bool    `json:"dynamic"`
	Closed              bool    `json:"closed"`
	lastSeq             uint16
	lastTS              uint32
	lastCRC             uint32
}

func receive(api *webrtc.API, s *signal, sources []any, start time.Time) (*webrtc.PeerConnection, []*health, error) {
	hs := []*health{}
	bySSRC := map[uint32]*health{}
	var sourceMutex sync.RWMutex
	t, err := s.call("createTransport", M{"direction": "recv"})
	if err != nil {
		return nil, hs, err
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, hs, err
	}
	var feedback *feedbackObserver
	for _, stat := range pc.GetStats() {
		if p, ok := stat.(webrtc.PeerConnectionStats); ok {
			if f, ok := feedbackCounters.Load(p.ID); ok {
				feedback = f.(*feedbackObserver)
			}
		}
	}
	if feedback == nil {
		pc.Close()
		return nil, hs, fmt.Errorf("feedback observer missing")
	}
	fail := func(e error) (*webrtc.PeerConnection, []*health, error) { closeReceiver(pc); return nil, hs, e }
	hasVideo := false
	for _, src := range sources {
		source := obj(src)
		kind := str(source["kind"])
		media := webrtc.RTPCodecTypeAudio
		if kind == "video" {
			media = webrtc.RTPCodecTypeVideo
			hasVideo = true
		}
		if _, err = pc.AddTransceiverFromKind(media, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			return fail(err)
		}
	}
	if hasVideo {
		probator, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
		if err != nil {
			return fail(err)
		}
		if err := probator.SetMid(probationMID); err != nil {
			return fail(err)
		}
		if err := probator.SetCodecPreferences([]webrtc.RTPCodecParameters{{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType: webrtc.MimeTypeVP8, ClockRate: 90000,
				RTCPFeedback: []webrtc.RTCPFeedback{{Type: "transport-cc"}},
			},
			PayloadType: probationPayloadType,
		}}); err != nil {
			return fail(err)
		}
	}
	var readers sync.WaitGroup
	var captureLife sync.Mutex
	captureClosing := false
	captureClosers.Store(pc, func() {
		captureLife.Lock()
		captureClosing = true
		captureLife.Unlock()
		pc.Close()
		readers.Wait()
	})
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		captureLife.Lock()
		if captureClosing {
			captureLife.Unlock()
			return
		}
		readers.Add(1)
		captureLife.Unlock()
		defer readers.Done()
		if track.SSRC() == probationSSRC {
			// Pion records TWCC arrivals inside ReadRTP. Drain this stream
			// so probes reach feedback without affecting media path counters.
			for {
				if _, _, err := track.ReadRTP(); err != nil {
					return
				}
			}
		}
		sourceMutex.RLock()
		h := bySSRC[uint32(track.SSRC())]
		sourceMutex.RUnlock()
		if h == nil {
			return
		}
		kind := h.Kind
		var captured *os.File
		if captureDirectory != "" {
			var e error
			captured, e = os.Create(filepath.Join(captureDirectory, kind+"-"+h.Producer+".frames"))
			if e != nil {
				emit(M{"captureError": e.Error()})
				return
			}
			defer captured.Close()
		}
		writeFrame := func(frame []byte) {
			if captured != nil {
				var size [4]byte
				binary.BigEndian.PutUint32(size[:], uint32(len(frame)))
				if _, e := captured.Write(size[:]); e != nil {
					panic(e)
				}
				if _, e := captured.Write(frame); e != nil {
					panic(e)
				}
			}
		}
		captureReady := false
		var builder *samplebuilder.SampleBuilder
		if kind == "video" {
			builder = samplebuilder.New(512, &codecs.VP8Packet{}, 90000)
		}
		for {
			p, _, e := track.ReadRTP()
			if e != nil {
				return
			}
			h.Lock()
			if h.Packets == 0 {
				h.FirstMs = float64(time.Since(start).Microseconds()) / 1000
				h.FirstAt = time.Now().UnixMilli()
				h.SSRC = p.SSRC
			} else {
				if p.Timestamp != h.lastTS {
					h.TimestampChanges++
				}
				if p.SequenceNumber != h.lastSeq+1 {
					h.SequenceGaps++
				}
				if crc32.ChecksumIEEE(p.Payload) != h.lastCRC {
					h.PayloadChanges++
				}
			}
			h.Packets++
			if kind == "audio" {
				writeFrame(p.Payload)
			}
			if len(p.GetExtension(h.twccID)) >= 2 {
				h.TWCCPackets++
			}
			h.Bytes += uint64(len(p.Payload))
			h.lastSeq = p.SequenceNumber
			h.lastTS = p.Timestamp
			h.lastCRC = crc32.ChecksumIEEE(p.Payload)
			if kind == "video" {
				descriptor := &codecs.VP8Packet{}
				if _, e := descriptor.Unmarshal(p.Payload); e == nil {
					layer := h.Temporal[descriptor.TID]
					if layer == nil {
						layer = &layerProgress{}
						h.Temporal[descriptor.TID] = layer
					}
					if layer.Packets > 0 && layer.lastTS != p.Timestamp {
						layer.TimestampChanges++
					}
					layer.Packets++
					layer.lastTS = p.Timestamp
				}
				builder.Push(p)
				for sample := builder.Pop(); sample != nil; sample = builder.Pop() {
					h.Frames++
					b := sample.Data
					if len(b) >= 10 && b[0]&1 == 0 && b[3] == 0x9d && b[4] == 1 && b[5] == 0x2a {
						h.Keyframes++
						h.Width = (int(b[6]) | int(b[7])<<8) & 16383
						h.Height = (int(b[8]) | int(b[9])<<8) & 16383
					}
					if sample.PrevDroppedPackets > 0 {
						captureReady = false
					}
					if len(b) >= 10 && b[0]&1 == 0 && b[3] == 0x9d && b[4] == 1 && b[5] == 0x2a {
						captureReady = true
					}
					if captureReady {
						writeFrame(sample.Data)
					}
					if h.Width > 0 && h.Height > 0 {
						key := fmt.Sprintf("%dx%d", h.Width, h.Height)
						r := h.Resolutions[key]
						if r == nil {
							r = &resolutionProgress{}
							h.Resolutions[key] = r
						}
						r.CompleteFrames++
					}
				}
			}
			h.Unlock()
		}
	})
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return fail(err)
	}
	if err = pc.SetLocalDescription(offer); err != nil {
		return fail(err)
	}
	caps := M{"codecs": []any{M{"kind": "audio", "mimeType": "audio/opus", "preferredPayloadType": 111, "clockRate": 48000, "channels": 2, "parameters": M{}, "rtcpFeedback": []any{}}, M{"kind": "video", "mimeType": "video/VP8", "preferredPayloadType": 96, "clockRate": 90000, "parameters": M{}, "rtcpFeedback": []any{M{"type": "nack"}, M{"type": "nack", "parameter": "pli"}, M{"type": "ccm", "parameter": "fir"}}}}, "headerExtensions": []any{}}
	twccID := 0
	for _, line := range strings.Split(offer.SDP, "\r\n") {
		if strings.HasPrefix(line, "a=extmap:") && strings.Contains(line, transportCCURI) {
			twccID, _ = strconv.Atoi(strings.Split(strings.TrimPrefix(strings.Fields(line)[0], "a=extmap:"), "/")[0])
			break
		}
	}
	if twccID == 0 {
		return fail(fmt.Errorf("Pion offer has no transport-cc extension"))
	}
	for _, v := range list(caps["codecs"]) {
		c := obj(v)
		c["rtcpFeedback"] = append(list(c["rtcpFeedback"]), M{"type": "transport-cc"})
	}
	caps["headerExtensions"] = []any{M{"kind": "audio", "uri": transportCCURI, "preferredId": twccID, "preferredEncrypt": false, "direction": "recvonly"}, M{"kind": "video", "uri": transportCCURI, "preferredId": twccID, "preferredEncrypt": false, "direction": "recvonly"}}
	// Pion's local offer supplies the endpoint fingerprint; server is ICE-lite/passive DTLS.
	fingerprint := ""
	for _, line := range strings.Split(offer.SDP, "\r\n") {
		if strings.HasPrefix(line, "a=fingerprint:sha-256 ") {
			fingerprint = strings.TrimPrefix(line, "a=fingerprint:sha-256 ")
			break
		}
	}
	_, err = s.call("connectTransport", M{"transportId": t["id"], "dtlsParameters": M{"role": "client", "fingerprints": []any{M{"algorithm": "sha-256", "value": fingerprint}}}})
	if err != nil {
		return fail(err)
	}
	ip := obj(t["iceParameters"])
	dtls := obj(t["dtlsParameters"])
	fp := obj(list(dtls["fingerprints"])[0])
	lines := []string{"v=0", "o=- 0 0 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=ice-lite"}
	mids := []string{}
	for i := range sources {
		mids = append(mids, strconv.Itoa(i))
	}
	if hasVideo {
		mids = append(mids, probationMID)
	}
	lines = append(lines, "a=group:BUNDLE "+strings.Join(mids, " "))
	consumers := []M{}
	for i, src := range sources {
		source := obj(src)
		kind := str(source["kind"])
		c, err := s.call("consume", M{"transportId": t["id"], "producerId": source["id"], "rtpCapabilities": caps})
		if err != nil && kind == "audio" && strings.Contains(err.Error(), "policy_paused") {
			lines = append(lines, "m=audio 9 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=mid:"+strconv.Itoa(i), "a=inactive", "a=rtcp-mux", "a=rtpmap:111 opus/48000/2", "a=ice-ufrag:"+str(ip["usernameFragment"]), "a=ice-pwd:"+str(ip["password"]), "a=fingerprint:"+str(fp["algorithm"])+" "+str(fp["value"]), "a=setup:passive")
			emit(M{"receiver": s.receiver, "initialAudioPolicyRaced": source["id"]})
			continue
		}
		if err != nil {
			return fail(err)
		}
		consumers = append(consumers, c)
		rp := obj(c["rtpParameters"])
		codec := obj(list(rp["codecs"])[0])
		pt := str(codec["payloadType"])
		enc := obj(list(rp["encodings"])[0])
		ssrc := str(enc["ssrc"])
		lines = append(lines, "m="+kind+" 9 UDP/TLS/RTP/SAVPF "+pt, "c=IN IP4 0.0.0.0", "a=mid:"+strconv.Itoa(i), "a=sendonly", "a=rtcp-mux", "a=ice-ufrag:"+str(ip["usernameFragment"]), "a=ice-pwd:"+str(ip["password"]), "a=fingerprint:"+str(fp["algorithm"])+" "+str(fp["value"]), "a=setup:passive")
		rtpmap := "opus/48000/2"
		if kind == "video" {
			rtpmap = "VP8/90000"
		}
		lines = append(lines, "a=rtpmap:"+pt+" "+rtpmap, "a=ssrc:"+ssrc+" cname:flock", "a=ssrc:"+ssrc+" msid:flock "+str(c["id"]), "a=msid:flock "+str(c["id"]))
		for _, v := range list(codec["rtcpFeedback"]) {
			fb := obj(v)
			line := "a=rtcp-fb:" + pt + " " + str(fb["type"])
			if p, ok := fb["parameter"].(string); ok && p != "" {
				line += " " + p
			}
			lines = append(lines, line)
		}
		negotiatedID := 0
		for _, v := range list(rp["headerExtensions"]) {
			e := obj(v)
			lines = append(lines, "a=extmap:"+str(e["id"])+" "+str(e["uri"]))
			if e["uri"] == transportCCURI {
				negotiatedID = int(e["id"].(float64))
			}
		}
		if kind == "video" && negotiatedID != twccID {
			return fail(fmt.Errorf("server transport-cc mismatch offerId=%d actualId=%d extensions=%v", twccID, negotiatedID, rp["headerExtensions"]))
		}

		for _, v := range list(t["iceCandidates"]) {
			a := obj(v)
			lines = append(lines, fmt.Sprintf("a=candidate:%v 1 %v %v %v %v typ host", a["foundation"], a["protocol"], str(a["priority"]), a["ip"], str(a["port"])))
		}
		lines = append(lines, "a=end-of-candidates")
		h := &health{Expected: true, feedback: feedback, twccID: uint8(negotiatedID), TWCCNegotiated: negotiatedID > 0, pc: pc, Kind: kind, Producer: str(source["id"]), Temporal: map[uint8]*layerProgress{}, Resolutions: map[string]*resolutionProgress{}}
		hs = append(hs, h)
		bySSRC[uint32(enc["ssrc"].(float64))] = h
	}
	if hasVideo {
		pt := strconv.Itoa(probationPayloadType)
		lines = append(lines, "m=video 9 UDP/TLS/RTP/SAVPF "+pt, "c=IN IP4 0.0.0.0",
			"a=mid:"+probationMID, "a=sendonly", "a=rtcp-mux", "a=rtpmap:"+pt+" VP8/90000",
			"a=rtcp-fb:"+pt+" transport-cc", fmt.Sprintf("a=extmap:%d %s", twccID, transportCCURI),
			fmt.Sprintf("a=ssrc:%d cname:probator", probationSSRC),
			fmt.Sprintf("a=ssrc:%d msid:flock probator", probationSSRC), "a=msid:flock probator",
			"a=ice-ufrag:"+str(ip["usernameFragment"]), "a=ice-pwd:"+str(ip["password"]),
			"a=fingerprint:"+str(fp["algorithm"])+" "+str(fp["value"]), "a=setup:passive")
	}
	lines = append(lines, "")
	if err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: strings.Join(lines, "\r\n") + "\r\n"}); err != nil {
		return fail(err)
	}
	for _, c := range consumers {
		_, err = s.call("resume", M{"consumerId": c["id"]})
		if err != nil && c["kind"] == "audio" && (strings.Contains(err.Error(), "policy_paused") || strings.Contains(err.Error(), "Unknown consumer")) {
			for _, h := range hs {
				if h.Producer == str(c["producerId"]) {
					h.Expected = false
					h.Closed = true
				}
			}
			_, _ = s.call("closeConsumer", M{"consumerId": c["id"]})
			emit(M{"receiver": s.receiver, "initialAudioResumeRaced": c["producerId"]})
			continue
		}
		if err != nil {
			return fail(err)
		}
		if s.durations["firstConsumerReadyMs"] == nil {
			s.durations["firstConsumerReadyMs"] = float64(time.Since(start).Microseconds()) / 1000
		}
	}
	// Lost keyframes or reference packets require receiver feedback, as on a
	// browser receive path. Request a keyframe while an expected video path has
	// not assembled a frame for one second; keep observing after startup.
	go func() {
		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()
		type progress struct {
			frames uint64
			at     time.Time
		}
		last := map[uint32]progress{}
		for range ticker.C {
			if pc.ConnectionState() == webrtc.PeerConnectionStateClosed || pc.ConnectionState() == webrtc.PeerConnectionStateFailed {
				return
			}
			var requests []rtcp.Packet
			sourceMutex.RLock()
			for ssrc, h := range bySSRC {
				h.Lock()
				now := time.Now()
				previous, known := last[ssrc]
				if !known || previous.frames != h.Frames {
					previous = progress{h.Frames, now}
					last[ssrc] = previous
				}
				missing := h.Kind == "video" && h.Expected && !h.Closed && (h.Keyframes == 0 || now.Sub(previous.at) >= time.Second)
				h.Unlock()
				if missing {
					requests = append(requests, &rtcp.PictureLossIndication{MediaSSRC: ssrc})
				}
			}
			sourceMutex.RUnlock()
			if len(requests) > 0 {
				_ = pc.WriteRTCP(requests)
			}
		}
	}()

	// Adding a selected microphone reuses this authenticated receive transport and
	// renegotiates the real endpoint PC; it never consumes an unselected source.
	var negotiation sync.Mutex
	sessions.Store(pc, &dynamicSession{add: func(raw any) (result *health, resultError error) {
		negotiation.Lock()
		defer negotiation.Unlock()
		source := obj(raw)
		c, e := s.call("consume", M{"transportId": t["id"], "producerId": source["id"], "rtpCapabilities": caps})
		if e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		committed := false
		defer func() {
			if !committed {
				_, _ = s.call("closeConsumer", M{"consumerId": c["id"]})
			}
		}()
		transceiver, e := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
		if e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		offer, e := pc.CreateOffer(nil)
		if e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		if e = pc.SetLocalDescription(offer); e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		rp := obj(c["rtpParameters"])
		codec := obj(list(rp["codecs"])[0])
		enc := obj(list(rp["encodings"])[0])
		ssrc := str(enc["ssrc"])
		pt := str(codec["payloadType"])
		mid := transceiver.Mid()
		mids = append(mids, mid)
		for i, line := range lines {
			if strings.HasPrefix(line, "a=group:BUNDLE ") {
				lines[i] = "a=group:BUNDLE " + strings.Join(mids, " ")
			}
		}
		lines = append(lines, "m=audio 9 UDP/TLS/RTP/SAVPF "+pt, "c=IN IP4 0.0.0.0", "a=mid:"+mid, "a=sendonly", "a=rtcp-mux", "a=ice-ufrag:"+str(ip["usernameFragment"]), "a=ice-pwd:"+str(ip["password"]), "a=fingerprint:"+str(fp["algorithm"])+" "+str(fp["value"]), "a=setup:passive", "a=rtpmap:"+pt+" opus/48000/2", "a=ssrc:"+ssrc+" cname:flock", "a=ssrc:"+ssrc+" msid:flock "+str(c["id"]), "a=msid:flock "+str(c["id"]))
		for _, v := range list(rp["headerExtensions"]) {
			ext := obj(v)
			lines = append(lines, "a=extmap:"+str(ext["id"])+" "+str(ext["uri"]))
		}
		for _, v := range list(t["iceCandidates"]) {
			a := obj(v)
			lines = append(lines, fmt.Sprintf("a=candidate:%v 1 %v %v %v %v typ host", a["foundation"], a["protocol"], str(a["priority"]), a["ip"], str(a["port"])))
		}
		lines = append(lines, "a=end-of-candidates")
		h := &health{Dynamic: true, Expected: true, feedback: feedback, pc: pc, Kind: "audio", Producer: str(source["id"]), Temporal: map[uint8]*layerProgress{}, Resolutions: map[string]*resolutionProgress{}}
		sourceMutex.Lock()
		bySSRC[uint32(enc["ssrc"].(float64))] = h
		sourceMutex.Unlock()
		if e = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: strings.Join(lines, "\r\n") + "\r\n"}); e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		if _, e = s.call("resume", M{"consumerId": c["id"]}); e != nil {
			return nil, fmt.Errorf("dynamic negotiation: %w", e)
		}
		committed = true
		return h, nil
	}})
	return pc, hs, nil
}
func main() {
	subjectPrefix := flag.String("subject-prefix", "native", "participant subject prefix for independent receiver shards")
	base := flag.String("url", "http://127.0.0.1:7898", "grant/signaling host")
	room := flag.String("room", "", "publisher room")
	n := flag.Int("n", 1, "receivers")
	width := flag.Int("burst", 20, "concurrent joins")
	warmup := flag.Duration("warmup", 3*time.Second, "settle before hold baseline")
	hold := flag.Duration("hold", 10*time.Second, "media hold after final join")
	thumbnailLayer := flag.Int("camera-layer", 2, "camera spatial layer (0 for thumbnail workload)")
	visibleLimit := flag.Int("visible-limit", 16, "maximum visible cameras per receiver (camera pins inside, screens on top)")
	visibleOffset := flag.Int("visible-offset", 0, "camera inventory offset for independent selection (spread across receivers to model divergent demand)")
	stageFollow := flag.Bool("stage-follow", false, "follow the server shared stage instead of independent selection")
	pinExtra := flag.Bool("pin-extra", false, "request one full-resolution camera inside the visible budget")
	flag.StringVar(&captureDirectory, "capture-dir", "", "optional encoded frame capture directory")
	flag.Parse()
	if captureDirectory != "" {
		if e := os.MkdirAll(captureDirectory, 0700); e != nil {
			panic(e)
		}
	}
	if *thumbnailLayer < 0 || *thumbnailLayer > 2 {
		panic("camera-layer must be 0..2")
	}
	if *visibleLimit < 1 || *visibleLimit > 49 {
		panic("visible-limit must be 1..49")
	}
	if *visibleOffset < 0 || *visibleOffset > 49 {
		panic("visible-offset must be 0..49")
	}
	if *n < 1 || *n > 1000 || *width < 1 || *width > 1000 || *hold <= 0 || *warmup < 0 || *room == "" {
		fmt.Fprintln(os.Stderr, "require room, 1..1000 receivers/burst, positive hold and nonnegative warmup")
		os.Exit(1)
	}
	settings := webrtc.SettingEngine{}
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	media := &webrtc.MediaEngine{}
	if err := media.RegisterDefaultCodecs(); err != nil {
		panic(err)
	}
	// Match the pinned router's MID/RID/repair/absolute-send-time/TWCC ID order.
	// Only negotiated extensions are emitted in the answer.
	if err := webrtc.ConfigureSimulcastExtensionHeaders(media); err != nil {
		panic(err)
	}
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo} {
		if err := media.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time"}, kind); err != nil {
			panic(err)
		}
	}
	registry := &interceptor.Registry{}
	registry.Add(feedbackFactory{})
	if err := webrtc.RegisterDefaultInterceptors(media, registry); err != nil {
		panic(err)
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings), webrtc.WithMediaEngine(media), webrtc.WithInterceptorRegistry(registry))
	var wg sync.WaitGroup
	sem := make(chan struct{}, *width)
	var mu sync.Mutex
	closers := []func(){}
	paths := []*health{}
	var actors sync.WaitGroup
	stopActors := make(chan struct{})
	failures := 0
	for i := 0; i < *n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			start := time.Now()
			timings := M{}
			bad := func(e error) { mu.Lock(); failures++; mu.Unlock(); emit(M{"receiver": i, "error": e.Error()}) }
			body, _ := json.Marshal(M{"room": *room, "subject": fmt.Sprintf("%s-%d", *subjectPrefix, i), "actions": []string{"subscribe"}})
			client := http.Client{Timeout: 35 * time.Second}
			resp, e := client.Post(*base+"/grant", "application/json", bytes.NewReader(body))
			if e != nil {
				bad(e)
				return
			}
			var grant M
			e = json.NewDecoder(resp.Body).Decode(&grant)
			resp.Body.Close()
			if e != nil {
				bad(e)
				return
			}
			timings["grantMs"] = float64(time.Since(start).Microseconds()) / 1000
			ws, _, e := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(*base, "http")+"/signal", nil)
			if e != nil {
				bad(e)
				return
			}
			s := &signal{ws: ws, receiver: i, durations: M{}}
			mu.Lock()
			closers = append(closers, func() { ws.Close() })
			mu.Unlock()
			grant["protocol"] = 1
			grant["receiverDemandProtocol"] = 1
			grant["initialReceiverDemand"] = M{"revision": 1, "visible": []any{}, "pins": []any{}}
			begin := time.Now()
			var joined M
			deadline := start.Add(3 * time.Second)
			attempts := 0
			for {
				attempts++
				joined, e = s.call("join", grant)
				if e == nil || !strings.Contains(e.Error(), "room_busy") {
					break
				}
				remaining := time.Until(deadline)
				if remaining <= 0 {
					break
				}
				pause := time.Duration(50+(i*17+attempts*29)%150) * time.Millisecond
				if pause > remaining {
					pause = remaining
				}
				time.Sleep(pause)
				if time.Now().After(deadline) {
					break
				}
			}
			timings["joinAttempts"] = attempts
			if e != nil {
				bad(e)
				return
			}
			timings["joinReplyMs"] = float64(time.Since(begin).Microseconds()) / 1000
			timings["admittedMs"] = float64(time.Since(start).Microseconds()) / 1000
			emit(M{"receiver": i, "admitted": true, "admittedMs": timings["admittedMs"], "execution": joined["execution"]})
			inventory := list(joined["producers"])
			sources := inventory
			// Shared-stage measurement: -stage-follow projects the server stage
			// instead of an independent first-N selection; -visible-offset spreads
			// independent selections across receivers to model divergent demand.
			stageSet := map[string]bool{}
			stageActive := false
			if st, ok := joined["sharedStage"].(map[string]any); ok {
				if act, _ := st["active"].(bool); act {
					stageActive = true
					if members, ok := st["members"].([]any); ok {
						for _, m := range members {
							if id, ok := m.(string); ok {
								stageSet[id] = true
							}
						}
					}
				}
			}
			followStage := *stageFollow && stageActive
			cameraRaws := []any{}
			for _, raw := range sources {
				source := obj(raw)
				if source["kind"] == "video" && source["source"] != "screen" {
					cameraRaws = append(cameraRaws, raw)
				}
			}
			// Personal pins sit inside the visible-camera budget (decision
			// 0012): reserve one camera slot for the pin so visible plus
			// camera pins never exceed the limit. Screens stay on top.
			visibleCap := *visibleLimit
			if *pinExtra {
				visibleCap = *visibleLimit - 1
			}
			wantVisible := []any{}
			if followStage {
				for _, raw := range cameraRaws {
					if stageSet[str(obj(raw)["id"])] {
						wantVisible = append(wantVisible, raw)
					}
					if len(wantVisible) >= visibleCap {
						break
					}
				}
			} else if len(cameraRaws) > 0 {
				start := *visibleOffset % len(cameraRaws)
				for k := 0; k < len(cameraRaws) && len(wantVisible) < visibleCap; k++ {
					wantVisible = append(wantVisible, cameraRaws[(start+k)%len(cameraRaws)])
				}
			}
			wantSet := map[string]bool{}
			for _, raw := range wantVisible {
				wantSet[str(obj(raw)["id"])] = true
			}
			visible := []any{}
			pins := []any{}
			screenPins := []any{}
			selected := []any{}
			audioCount := 0
			extraPinned := false
			for _, raw := range sources {
				source := obj(raw)
				if source["kind"] == "video" {
					if source["source"] == "screen" {
						pin := M{"producerId": source["id"], "spatialLayer": 0, "temporalLayer": 2}
						pins = append(pins, pin)
						screenPins = append(screenPins, pin)
					} else if wantSet[str(source["id"])] {
						visible = append(visible, M{"producerId": source["id"], "spatialLayer": *thumbnailLayer, "temporalLayer": 2})
					} else if *pinExtra && !extraPinned {
						pins = append(pins, M{"producerId": source["id"], "spatialLayer": 2, "temporalLayer": 2})
						extraPinned = true
					} else {
						continue
					}
				} else {
					if source["expected"] == false {
						continue
					}
					if audioCount >= 3 {
						continue
					}
					audioCount++
				}
				selected = append(selected, raw)
			}
			demandRev := 2
			if _, e = s.call("setReceiverDemand", M{"revision": demandRev, "visible": visible, "pins": pins}); e != nil {
				bad(e)
				return
			}
			emit(M{"receiver": i, "requestedDemand": M{"visible": visible, "pins": pins, "stageFollowed": followStage, "demandRev": demandRev}, "inventoryCount": len(sources)})
			sources = selected
			if len(sources) == 0 {
				bad(fmt.Errorf("no publications"))
				return
			}
			var pc *webrtc.PeerConnection
			var hs []*health
			{
				pc, hs, e = receive(api, s, sources, start)
				if e != nil {
					bad(e)
					return
				}
				mu.Lock()
				for _, h := range hs {
					h.Receiver = i
				}
				paths = append(paths, hs...)
				closers = append(closers, func() { closeReceiver(pc) })
				mu.Unlock()
			}
			// Track selected/evicted microphones and renew the same connection with fresh proof.
			actors.Add(1)
			go func() {
				defer actors.Done()
				renew := time.NewTicker(120 * time.Second)
				defer renew.Stop()
				known := map[string]*health{}
				for _, h := range hs {
					if !h.Closed {
						known[h.Producer] = h
					}
				}
				for {
					select {
					case <-stopActors:
						return
					case event := <-s.events:
						if event["event"] == "sharedStage" {
							// Stage followers track versioned updates as demand revisions.
							if followStage {
								d := obj(event["data"])
								members, _ := d["members"].([]any)
								vis := []any{}
								for _, m := range members {
									if mid, ok := m.(string); ok {
										vis = append(vis, M{"producerId": mid, "spatialLayer": *thumbnailLayer, "temporalLayer": 2})
									}
								}
								demandRev++
								if _, e := s.call("setReceiverDemand", M{"revision": demandRev, "visible": vis, "pins": screenPins}); e != nil {
									emit(M{"receiver": i, "stageDemandError": e.Error()})
								} else {
									emit(M{"receiver": i, "stageDemanded": M{"version": d["version"], "rev": demandRev}})
								}
							}
							continue
						}
						d := obj(event["data"])
						id := str(d["producerId"])
						if h := known[id]; h != nil {
							h.Lock()
							h.Expected = d["selected"] == true
							h.Unlock()
							if event["event"] == "receiverEvicted" {
								h.Lock()
								h.Closed = true
								h.Unlock()
								delete(known, id)
							}
						}
						if d["selected"] != true {
							continue
						}
						if known[id] != nil {
							continue
						}
						for _, raw := range inventory {
							src := obj(raw)
							if str(src["id"]) != id || src["kind"] != "audio" {
								continue
							}
							value, _ := sessions.Load(pc)
							h, e := value.(*dynamicSession).add(raw)
							if e != nil && (strings.Contains(e.Error(), "policy_paused") || strings.Contains(e.Error(), "Unknown consumer")) {
								emit(M{"receiver": i, "dynamicAudioPolicyRaced": id})
								continue
							}
							if e != nil {
								mu.Lock()
								failures++
								mu.Unlock()
								emit(M{"receiver": i, "dynamicSubscriptionError": e.Error(), "producer": id})
								continue
							}
							h.Receiver = i
							known[id] = h
							mu.Lock()
							paths = append(paths, h)
							mu.Unlock()
							emit(M{"receiver": i, "dynamicSubscribed": id, "at": time.Now().UnixMilli()})
						}
					case <-renew.C:
						response, e := client.Post(*base+"/grant", "application/json", bytes.NewReader(body))
						if e != nil {
							emit(M{"receiver": i, "renewError": e.Error()})
							continue
						}
						var fresh M
						e = json.NewDecoder(response.Body).Decode(&fresh)
						response.Body.Close()
						if e == nil {
							_, e = s.call("renew", fresh)
						}
						if e != nil {
							emit(M{"receiver": i, "renewError": e.Error()})
						} else {
							emit(M{"receiver": i, "authorityRenewed": true, "at": time.Now().UnixMilli()})
						}
					}
				}
			}()
			timings["readyMs"] = float64(time.Since(start).Microseconds()) / 1000
			emit(M{"receiver": i, "timings": timings, "wire": s.durations, "serverTiming": joined["scaleTiming"]})
		}(i)
	}
	wg.Wait()
	time.Sleep(*warmup)
	mu.Lock()
	initialPaths := append([]*health{}, paths...)
	mu.Unlock()
	for _, h := range initialPaths {
		h.Lock()
		h.basePackets = h.Packets
		h.baseFrames = h.Frames
		h.baseBytes = h.Bytes
		for _, r := range h.Resolutions {
			r.baseline = r.CompleteFrames
		}
		h.Unlock()
	}
	holdStart := time.Now()
	time.Sleep(*hold)
	close(stopActors)
	actors.Wait()
	for _, h := range paths {
		h.Lock()
		h.TWCCFeedbackEmitted = h.feedback.emitted.Load()
		h.ConnectionState = h.pc.ConnectionState().String()
		h.ICEState = h.pc.ICEConnectionState().String()
		h.HoldPackets = h.Packets - h.basePackets
		h.HoldFrames = h.Frames - h.baseFrames
		h.HoldBytes = h.Bytes - h.baseBytes
		h.HoldFps = float64(h.HoldFrames) / time.Since(holdStart).Seconds()
		for _, r := range h.Resolutions {
			r.HoldFrames = r.CompleteFrames - r.baseline
			r.HoldFps = float64(r.HoldFrames) / time.Since(holdStart).Seconds()
		}
		emit(h)
		if h.Expected && (h.HoldPackets < 2 || (h.Kind == "video" && h.HoldFrames < 2) || h.Packets < 2 || h.TimestampChanges == 0 || h.PayloadChanges == 0 || (h.Kind == "video" && (h.Frames < 2 || h.Keyframes == 0))) {
			failures++
		}
		h.Unlock()
	}
	for _, close := range closers {
		close()
	}
	activeAudio := 0
	everAudio := 0
	for _, h := range paths {
		if h.Kind == "audio" {
			everAudio++
			if h.Expected {
				activeAudio++
			}
		}
	}
	emit(M{"requested": *n, "paths": len(paths), "failures": failures, "activeAudioPaths": activeAudio, "everAudioPaths": everAudio})
	if failures > 0 {
		os.Exit(2)
	}
}
