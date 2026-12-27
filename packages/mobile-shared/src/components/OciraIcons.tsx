import Svg, { Path } from "react-native-svg";

// Rounded outlines on a 24-unit grid. The second path can carry the active color.
function glyph(outline: string, detail: string) {
  return function Glyph({ size = 22, color = "#1B1D36", strokeWidth = 1.85, detailColor = color }: {
    size?: number; color?: string; strokeWidth?: number; detailColor?: string;
  }) {
    const pen = { fill: "none", strokeWidth, strokeLinecap: "round", strokeLinejoin: "round" } as const;
    return <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
      <Path {...pen} stroke={color} d={outline} />
      <Path {...pen} stroke={detailColor} d={detail} />
    </Svg>;
  };
}

export const Talk = glyph("M21.5 11.3c0 5-4 8.7-9.6 8.7-1.6 0-3-.3-4.1-.8l-5 1.5 1.1-4.6a8.2 8.2 0 0 1-1.4-4.8c0-5 4.1-8.7 9.5-8.7s9.5 3.7 9.5 8.7Z", "M8 10v.6m8-.6v.6m-6.5 2.5q2.5 2.7 5 0");
export const Jobs = glyph("M7 4.5H6A2.5 2.5 0 0 0 3.5 7v12A2.5 2.5 0 0 0 6 21.5h12a2.5 2.5 0 0 0 2.5-2.5V7A2.5 2.5 0 0 0 18 4.5h-1M9 2h6q2 0 2 2.5T15 7H9Q7 7 7 4.5T9 2Z", "m8.5 14 2.3 2.2 4.9-5");
export const Team = glyph("M15 21H4q-2 0-2-2c0-3 3.4-5 7.5-5S17 16 17 19q0 2-2 2ZM13.7 7.1a4.2 4.2 0 1 1-8.4 0 4.2 4.2 0 1 1 8.4 0Z", "M17 3.8c4.7.8 4.4 7.3 0 7.6M19 14.6c2.5 1 3.2 2.6 3 4.5");
export const Controls = glyph("M3 7h3m6 0h9M3 17h9m6 0h3", "M12 7a3 3 0 1 0-6 0 3 3 0 1 0 6 0Zm6 10a3 3 0 1 0-6 0 3 3 0 1 0 6 0Z");
export const Inbox = glyph("M3 5.5h18M3 12h12M3 18.5h9", "M19.2 17.6v.2");
export const Compose = glyph("M12 4H6Q3 4 3 7v11q0 3 3 3h11q3 0 3-3v-6", "m9 15 1-4 8-8q1.3-1.3 3 .4 1.5 1.6.2 2.8l-8 8Z");
export const Send = glyph("M3 10.4 20.7 3a.6.6 0 0 1 .8.8l-7.7 17q-.5 1.1-1.1 0L10 14l-7-2.6q-1-.5 0-1Z", "m10 14 5.2-5.1");
export const SoundWave = glyph("M3 10v4m4.5-8v12M16.5 7v10M21 10v4","M12 3v18");
export const Computer = glyph("M4 16V6q0-2 2-2h12q2 0 2 2v10M2 16h20v1q0 3-3 3H5q-3 0-3-3Z","M9 9v.5m6-.5v.5M10 12q2 1.5 4 0");
export const Letter = glyph("M6 4.5h12q3.5 0 3.5 3.5v8q0 3.5-3.5 3.5H6q-3.5 0-3.5-3.5V8q0-3.5 3.5-3.5Z","m3.5 6 7 6q1.5 1.2 3 0l7-6");
export const Phone = glyph("M8.5 2h7Q19 2 19 5.5v13q0 3.5-3.5 3.5h-7Q5 22 5 18.5v-13Q5 2 8.5 2Z", "M10 5h4m-3.4 13.7h2.8");
export const Scan = glyph("M3 8V6q0-3 3-3h2m8 0h2q3 0 3 3v2m0 8v2q0 3-3 3h-2M8 21H6q-3 0-3-3v-2","M3 12h18M8 8h3m4 0h1M8 16h1m4 0h3");
export const Notes = glyph("M5 3h12q3 0 3 3v12q0 3-3 3H5Z M3 7h4m-4 5h4m-4 5h4", "M11 8h5m-5 4h4");
export const Alerts = glyph("M6 10a6 6 0 1 1 12 0c0 4 2.5 4 2.5 6q0 1.5-2 1.5h-13q-2 0-2-1.5C3.5 14 6 14 6 10Z", "M12 4V2M9.5 20q2.5 3 5 0");
export const Privacy = glyph("M12 2Q8 5 3.8 5.5v5Q4 18 12 22q8-4 8.2-11.5v-5Q16 5 12 2Z", "M9 11.5l2 2.3 4.5-5");
export const ArchiveBox = glyph("M4 9v9q0 2 2 2h12q2 0 2-2V9M4 4h16q2 0 2 2v1q0 2-2 2H4Q2 9 2 7V6q0-2 2-2Z", "M10 13h4");
