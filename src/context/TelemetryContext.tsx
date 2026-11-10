"use client";

import React, { createContext, useContext, useState, useEffect, useRef } from "react";
import {
  getInitialTelemetryState,
  simulateStep,
  runAgents,
  defaultSimConfig,
  TelemetryState,
  SimulationConfig,
  AgentOutput,
} from "@/lib/simulation";
import { IBMGraniteStrategySupervisor } from "@/lib/mas/IBMGraniteStrategySupervisor";
import type { TelemetryFrameRecord } from "@/lib/db/dynamodb";

interface OpenF1Frame {
  rpm?: number;
  speed?: number;
  n_gear?: number;
}

interface TelemetryContextType {
  sessionId: string;
  telemetry: TelemetryState;
  config: SimulationConfig;
  agentResults: AgentOutput;
  isInferencing: boolean;
  setConfig: React.Dispatch<React.SetStateAction<SimulationConfig>>;
  setTelemetry: React.Dispatch<React.SetStateAction<TelemetryState>>;
  isPlaying: boolean;
  setIsPlaying: React.Dispatch<React.SetStateAction<boolean>>;
  simSpeed: number;
  setSimSpeed: React.Dispatch<React.SetStateAction<number>>;
  resetSimulation: () => void;
}

const TelemetryContext = createContext<TelemetryContextType | undefined>(undefined);

export function TelemetryProvider({ children }: { children: React.ReactNode }) {
  const [sessionId] = useState<string>(() => `aeros-live-${Date.now()}`);
  const [telemetry, setTelemetry] = useState<TelemetryState>(getInitialTelemetryState());
  const [config, setConfig] = useState<SimulationConfig>(defaultSimConfig);
  const [agentResults, setAgentResults] = useState<AgentOutput>(
    runAgents(getInitialTelemetryState(), defaultSimConfig)
  );

  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [simSpeed, setSimSpeed] = useState<number>(1);
  const [isInferencing, setIsInferencing] = useState<boolean>(false);

  // Replay Engine State
  const [replayData, setReplayData] = useState<OpenF1Frame[]>([]);
  const replayIndexRef = useRef(0);
  const tickCounterRef = useRef(0);
  const pendingFramesRef = useRef<TelemetryFrameRecord[]>([]);
  const telemetryRef = useRef(telemetry);

  useEffect(() => {
    telemetryRef.current = telemetry;
  }, [telemetry]);

  // MAS Supervisor Instance
  const supervisorRef = useRef(new IBMGraniteStrategySupervisor());

  // Fetch real OpenF1 Telemetry JSON
  useEffect(() => {
    fetch("/f1_live_telemetry_feed.json")
      .then((res) => res.json())
      .then((data: unknown) => {
        if (Array.isArray(data) && data.length > 0) {
          setReplayData(data as OpenF1Frame[]);
        }
      })
      .catch((err) => console.error("Error loading OpenF1 telemetry replay data:", err));
  }, []);

  // 1. FAST LOOP: Core Simulation Loop (10Hz to match OpenF1)
  useEffect(() => {
    if (!isPlaying) return;
    const intervalTime = 100; // 10Hz
    const elapsedSec = (intervalTime / 1000) * simSpeed;

    const timer = setInterval(() => {
      setTelemetry((prev) => {
        // Advance the mathematical simulation
        let nextState = simulateStep(prev, config, elapsedSec);

        // Inject REAL OpenF1 Telemetry data
        if (replayData.length > 0) {
          const frame = replayData[replayIndexRef.current];
          nextState = {
            ...nextState,
            rpm: frame.rpm ?? nextState.rpm,
            speed: frame.speed ?? nextState.speed,
            gear: frame.n_gear ?? nextState.gear,
          };
          replayIndexRef.current = (replayIndexRef.current + 1) % replayData.length;
        }

        // Sample at 1Hz (every 10 ticks) into batch buffer for DynamoDB persistence
        tickCounterRef.current += 1;
        if (tickCounterRef.current % 10 === 0) {
          pendingFramesRef.current.push({
            timestampMs: Date.now(),
            lap: nextState.lap,
            sector: nextState.sector,
            speed: Math.round(nextState.speed),
            rpm: Math.round(nextState.rpm),
            gear: nextState.gear,
            engineTemp: Math.round(nextState.engineTemp * 10) / 10,
            trackGrip: Math.round(nextState.trackGrip * 100) / 100,
            weather: nextState.weather,
            heartRate: nextState.heartRate,
            fatigue: Math.round(nextState.fatigue * 10) / 10,
            stress: Math.round(nextState.stress * 10) / 10,
            rearTireWearAvg:
              Math.round(((nextState.tireWear.rl + nextState.tireWear.rr) / 2) * 10) / 10,
            maxBrakeTemp: Math.round(
              Math.max(
                nextState.brakeTemp.fl,
                nextState.brakeTemp.fr,
                nextState.brakeTemp.rl,
                nextState.brakeTemp.rr
              )
            ),
          });
        }

        return nextState;
      });
    }, intervalTime);

    return () => clearInterval(timer);
  }, [isPlaying, config, simSpeed, replayData]);

  // 2. SLOW LOOP: Cognitive MAS Engine + DynamoDB Telemetry Batch Flush (every 3 seconds)
  useEffect(() => {
    if (!isPlaying) return;

    // Initial inference
    supervisorRef.current.inferStrategy(telemetryRef.current, config).then(setAgentResults);

    const aiTimer = setInterval(async () => {
      setIsInferencing(true);
      try {
        const newResults = await supervisorRef.current.inferStrategy(telemetryRef.current, config);
        setAgentResults(newResults);

        // Flush buffered 1Hz telemetry frames to DynamoDB API asynchronously
        if (pendingFramesRef.current.length > 0) {
          const framesToSend = pendingFramesRef.current.splice(0, 25);
          fetch("/api/telemetry", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId,
              frames: framesToSend,
              meta: {
                driver: "VER #1",
                circuit: "Silverstone",
                pushMode: config.pushMode,
              },
            }),
          }).catch(() => {
            // Non-blocking telemetry persistence
          });
        }
      } catch (err) {
        console.error("IBM Granite MAS Inference Error:", err);
      } finally {
        setTimeout(() => setIsInferencing(false), 500);
      }
    }, 3000);

    return () => clearInterval(aiTimer);
  }, [isPlaying, config, sessionId]);

  const resetSimulation = () => {
    setTelemetry(getInitialTelemetryState());
    setConfig(defaultSimConfig);
    replayIndexRef.current = 0;
    tickCounterRef.current = 0;
    pendingFramesRef.current = [];
  };

  return (
    <TelemetryContext.Provider
      value={{
        sessionId,
        telemetry,
        config,
        agentResults,
        isInferencing,
        setConfig,
        setTelemetry,
        isPlaying,
        setIsPlaying,
        simSpeed,
        setSimSpeed,
        resetSimulation,
      }}
    >
      {children}
    </TelemetryContext.Provider>
  );
}

export function useTelemetry() {
  const context = useContext(TelemetryContext);
  if (context === undefined) {
    throw new Error("useTelemetry must be used within a TelemetryProvider");
  }
  return context;
}
