package samplebuilder_test

import (
	"bytes"
	"flock/receivers/internal/samplebuilder"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"runtime"
	"testing"
)

func TestTrackMetadataFitsRequestedWindow(t *testing.T) {
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	builders := make([]*samplebuilder.SampleBuilder, 64)
	for i := range builders {
		builders[i] = samplebuilder.New(512, &codecs.VP8Packet{}, 90000)
	}
	runtime.ReadMemStats(&after)
	runtime.KeepAlive(builders)
	allocated := after.TotalAlloc - before.TotalAlloc
	t.Logf("FRAMEBUILDER_METADATA tracks=64 allocatedBytes=%d budgetBytes=%d", allocated, 4<<20)
	if allocated > 4<<20 {
		t.Fatalf("A bounded RTP reorder window must not allocate the entire sequence space per track: %d bytes", allocated)
	}
}
func TestReorderingAcrossSequenceWrapPreservesFrameBytes(t *testing.T) {
	b := samplebuilder.New(512, &codecs.VP8Packet{}, 90000)
	packet := func(seq uint16, ts uint32, marker bool, data []byte) *rtp.Packet {
		return &rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: seq, Timestamp: ts, Marker: marker}, Payload: data}
	}
	b.Push(packet(65535, 0, true, []byte{0, 3, 4}))
	b.Push(packet(65534, 0, false, []byte{0x10, 1, 2}))
	b.Push(packet(0, 3000, true, []byte{0x10, 5, 6}))
	a := b.Pop()
	if a == nil || !bytes.Equal(a.Data, []byte{1, 2, 3, 4}) {
		t.Fatalf("Reordered first frame = %#v", a)
	}
	b.Push(packet(1, 6000, true, []byte{0x10, 7, 8}))
	next := b.Pop()
	if next == nil || !bytes.Equal(next.Data, []byte{5, 6}) {
		t.Fatalf("Frame across wrap = %#v", next)
	}
}
