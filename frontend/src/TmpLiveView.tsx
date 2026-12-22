const startLive = async () => {
  const peerConnection = new RTCPeerConnection();
  const audioStream = await navigator.mediaDevices.getUserMedia({
    audio: true,
  });
  const track = audioStream.getAudioTracks()[0];
  const sender = peerConnection.addTrack(track, audioStream);

  const audio = new Audio();
  peerConnection.addEventListener("track", (e) => {
    audio.srcObject = new MediaStream([e.track]);
    audio.play().catch(console.error);
  });

  const dataChannel = peerConnection.createDataChannel("oai-events");

  dataChannel.onmessage = (event) => {
    const data = JSON.parse(event.data);
    console.log(data);
  };

  const sdpOffer = await peerConnection.createOffer();
  await peerConnection.setLocalDescription(sdpOffer);

  if (peerConnection.iceGatheringState !== "complete") {
    await new Promise<void>((resolve) => {
      const onStateChange = () => {
        if (peerConnection.iceGatheringState === "complete") {
          peerConnection.removeEventListener(
            "icegatheringstatechange",
            onStateChange,
          );
          resolve();
        }
      };

      peerConnection.addEventListener("icegatheringstatechange", onStateChange);
    });
  }

  const sdp = peerConnection.localDescription?.sdp;
  if (!sdp) {
    console.error({ message: "SDP is empty", sdp });
    return;
  }

  const response = await fetch("/api/webrtc-session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sdp }),
  });

  if (!response.ok) {
    throw new Error(await response.text());
  }

  const result = await response.json();
};

const testLive = async () => {
  await startLive();
};

export const TmpLiveView = () => {
  return <button onClick={testLive}>Test live</button>;
};
