/**
 * useSocket.js — Custom hook for Socket.io client (local dev / EC2 only)
 * Connects only when BACKEND_URL is not running over serverless Lambda.
 */
import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

const SOCKET_URL = import.meta.env.BACKEND_URL || '';

export const useSocket = () => {
  const socketRef = useRef(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    // Only connect Socket.io against local Express server; Lambda API Gateway HTTP does not support WS
    if (!SOCKET_URL || !SOCKET_URL.startsWith('http://localhost')) {
      return undefined;
    }

    const socket = io(SOCKET_URL, {
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 5,
      reconnectionDelay: 2000,
    });

    socket.on('connect',    () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));

    socketRef.current = socket;

    return () => {
      socket.disconnect();
    };
  }, []);

  return { socket: socketRef.current, connected };
};
