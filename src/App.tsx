import { useEffect, useRef, useState } from 'react';

const SIGNALING_URL = 'wss://inai-col3.fishrungames.com/signaling/';

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

type SignalingMessage =
  | { type: 'offer'; sdp: RTCSessionDescriptionInit }
  | { type: 'answer'; sdp: RTCSessionDescriptionInit }
  | { type: 'ice-candidate'; candidate: RTCIceCandidateInit }
  | { type: 'peer-left' };

export function App() {
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [callStatus, setCallStatus] = useState<string>('Ожидание подключения...');
  const [isCalling, setIsCalling] = useState<boolean>(false);
  const [isMicMuted, setIsMicMuted] = useState<boolean>(false);
  const [isCamOff, setIsCamOff] = useState<boolean>(false);
  const [mediaReady, setMediaReady] = useState<boolean>(false);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);

  // Отправка JSON в WebSocket
  const sendSignal = (data: SignalingMessage) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(data));
    }
  };

  // Очистка текущего P2P-соединения при сбросе или выходе собеседника
  const cleanupPeerConnection = () => {
    if (pcRef.current) {
      pcRef.current.ontrack = null;
      pcRef.current.onicecandidate = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }
    pendingCandidatesRef.current = [];
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    setIsCalling(false);
  };

  // Инициализация RTCPeerConnection
  const createPeerConnection = (): RTCPeerConnection => {
    cleanupPeerConnection();

    const pc = new RTCPeerConnection(ICE_SERVERS);

    // Добавляем локальные аудио и видео треки
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        if (localStreamRef.current) {
          pc.addTrack(track, localStreamRef.current);
        }
      });
    }

    // Когда получаем поток от собеседника
    pc.ontrack = (event) => {
      if (remoteVideoRef.current && event.streams[0]) {
        remoteVideoRef.current.srcObject = event.streams[0];
      }
    };

    // Отправка найденных ICE-кандидатов второму клиенту
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendSignal({
          type: 'ice-candidate',
          candidate: event.candidate.toJSON(),
        });
      }
    };

    // Отслеживание состояния P2P-связи
    pc.onconnectionstatechange = () => {
      switch (pc.connectionState) {
        case 'connecting':
          setCallStatus('Установка P2P-соединения...');
          break;
        case 'connected':
          setCallStatus('Собеседник на связи (P2P)');
          setIsCalling(true);
          break;
        case 'disconnected':
        case 'failed':
          setCallStatus('Связь прервана');
          cleanupPeerConnection();
          break;
        case 'closed':
          setCallStatus('Звонок завершен');
          break;
      }
    };

    pcRef.current = pc;
    return pc;
  };

  // Применение отложенных ICE-кандидатов после установки remoteDescription
  const flushPendingCandidates = async (pc: RTCPeerConnection) => {
    while (pendingCandidatesRef.current.length > 0) {
      const candidate = pendingCandidatesRef.current.shift();
      if (candidate) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          console.error('Ошибка добавления отложенного ICE candidate:', err);
        }
      }
    }
  };

  useEffect(() => {
    let isMounted = true;

    const init = async () => {
      try {
        // 1. Запрашиваем доступ к камере и микрофону
        const stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: true,
        });

        if (!isMounted) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        localStreamRef.current = stream;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
        setMediaReady(true);
      } catch (err) {
        console.error('Ошибка доступа к камере/микрофону:', err);
        setCallStatus('Нет доступа к камере или микрофону');
      }

      // 2. Подключаемся к signaling WebSocket серверу
      const ws = new WebSocket(SIGNALING_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!isMounted) return;
        setWsStatus('connected');
        setCallStatus('Готов к звонку');
      };

      ws.onclose = () => {
        if (!isMounted) return;
        setWsStatus('disconnected');
        setCallStatus('Отключено от signaling-сервера (возможно, зашел 3-й участник)');
        cleanupPeerConnection();
      };

      ws.onerror = () => {
        if (!isMounted) return;
        setCallStatus('Ошибка WebSocket соединения');
      };

      ws.onmessage = async (event) => {
        try {
          const msg: SignalingMessage = JSON.parse(event.data);

          if (msg.type === 'peer-left') {
            setCallStatus('Собеседник покинул комнату');
            cleanupPeerConnection();
            return;
          }

          if (msg.type === 'offer') {
            setCallStatus('Входящий вызов, подключение...');
            const pc = createPeerConnection();
            await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            await flushPendingCandidates(pc);

            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendSignal({ type: 'answer', sdp: answer });
            setIsCalling(true);
          }

          if (msg.type === 'answer') {
            const pc = pcRef.current;
            if (pc) {
              await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
              await flushPendingCandidates(pc);
            }
          }

          if (msg.type === 'ice-candidate') {
            const pc = pcRef.current;
            if (pc && pc.remoteDescription) {
              await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
            } else {
              pendingCandidatesRef.current.push(msg.candidate);
            }
          }
        } catch (err) {
          console.error('Ошибка обработки сообщения signaling:', err);
        }
      };
    };

    init();

    return () => {
      isMounted = false;
      cleanupPeerConnection();
      if (wsRef.current) {
        wsRef.current.close();
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
      }
    };
  }, []);

  // Инициация звонка (создание Offer)
  const handleStartCall = async () => {
    try {
      setCallStatus('Вызов собеседника...');
      const pc = createPeerConnection();
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendSignal({ type: 'offer', sdp: offer });
      setIsCalling(true);
    } catch (err) {
      console.error('Ошибка при создании offer:', err);
      setCallStatus('Не удалось начать звонок');
    }
  };

  // Завершение звонка
  const handleEndCall = () => {
    cleanupPeerConnection();
    sendSignal({ type: 'peer-left' });
    setCallStatus('Звонок завершен');
  };

  // Вкл/выкл микрофона
  const toggleMic = () => {
    if (!localStreamRef.current) return;
    localStreamRef.current.getAudioTracks().forEach((track) => {
      track.enabled = !track.enabled;
    });
    setIsMicMuted((prev) => !prev);
  };

  // Вкл/выкл камеры
  const toggleCamera = () => {
    if (!localStreamRef.current) return;
    localStreamRef.current.getVideoTracks().forEach((track) => {
      track.enabled = !track.enabled;
    });
    setIsCamOff((prev) => !prev);
  };

  return (
    <div className="app-container">
      <header className="header">
        <h1>INAI // 1-on-1 Video Interview</h1>
        <div className={`status-badge ${wsStatus === 'connected' ? 'connected' : ''}`}>
          WS: {wsStatus === 'connected' ? 'ONLINE' : wsStatus.toUpperCase()} — {callStatus}
        </div>
      </header>

      <main className="video-grid">
        <div className="video-card">
          <video ref={localVideoRef} autoPlay playsInline muted />
          <span className="video-label">ВЫ {isMicMuted ? '[MIC OFF]' : ''} {isCamOff ? '[CAM OFF]' : ''}</span>
        </div>

        <div className="video-card">
          <video ref={remoteVideoRef} autoPlay playsInline />
          <span className="video-label">СОБЕСЕДНИК</span>
        </div>
      </main>

      <footer className="controls">
        <button
          className="primary"
          onClick={handleStartCall}
          disabled={wsStatus !== 'connected' || isCalling || !mediaReady}
        >
          Позвонить
        </button>

        <button onClick={toggleMic} disabled={!mediaReady}>
          {isMicMuted ? 'Включить микрофон' : 'Выключить микрофон'}
        </button>

        <button onClick={toggleCamera} disabled={!mediaReady}>
          {isCamOff ? 'Включить камеру' : 'Выключить камеру'}
        </button>

        <button className="danger" onClick={handleEndCall} disabled={!isCalling}>
          Завершить
        </button>
      </footer>
    </div>
  );
}

export default App;