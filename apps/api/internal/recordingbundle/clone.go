package recordingbundle

func cloneBundleShallow(input Bundle) Bundle {
	output := input
	output.Fragments = make([]RTPFragment, len(input.Fragments))
	for index, fragment := range input.Fragments {
		output.Fragments[index].Track = fragment.Track
		output.Fragments[index].Packets = make([]RTPPacket, len(fragment.Packets))
		copy(output.Fragments[index].Packets, fragment.Packets)
	}
	output.TrackTimeline = append([]TrackTimelineEvent(nil), input.TrackTimeline...)
	output.LayoutTimeline = append([]LayoutTimelineEvent(nil), input.LayoutTimeline...)
	output.Gaps = append([]Gap(nil), input.Gaps...)
	return output
}

// cloneBundle is the deep-copy form used at API boundaries that promise
// callers ownership of every payload buffer.
func cloneBundle(input Bundle) Bundle {
	output := cloneBundleShallow(input)
	for index, fragment := range input.Fragments {
		for packetIndex, packet := range fragment.Packets {
			output.Fragments[index].Packets[packetIndex].Payload = append([]byte(nil), packet.Payload...)
		}
	}
	return output
}
