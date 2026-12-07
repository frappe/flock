package samplebuilder_test

import (
	"flock/receivers/internal/samplebuilder"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"testing"
)

func TestLowRatePacketHoleReleasesLaterFrames(t *testing.T) {
	b := samplebuilder.New(512, &codecs.VP8Packet{}, 90000)
	frames := 0
	for i := 0; i < 120; i++ {
		if i == 1 {
			continue
		}
		b.Push(&rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: uint16(i), Timestamp: uint32(i * 9000), Marker: true}, Payload: []byte{0x10, 1, 2}})
		for frame := b.Pop(); frame != nil; frame = b.Pop() {
			frames++
		}
	}
	t.Logf("offered=120 missing=1 duration=12s frames=%d", frames)
	if frames < 110 {
		t.Fatalf("one hole stalled later complete frames: %d", frames)
	}
}
