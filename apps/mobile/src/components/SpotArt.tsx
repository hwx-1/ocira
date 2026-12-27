import Svg, { Path } from "react-native-svg";

// Small ink illustrations for navigation, decision dialogs and form headers.
// The paper, ink and shadow are part of the illustration in both themes.
const ink = "#222344";
const iris = "#807BFF";
const lilac = "#D0CFFF";
const apricot = "#FF805D";
const gold = "#FFCE58";
const paper = "#FFFEF7";
const mint = "#72E1C2";
const pen = { stroke: ink, strokeWidth: 2.8, strokeLinejoin: "round", strokeLinecap: "round", fill: "none" } as const;

function drawing(kind: Spot) {
  switch (kind) {
    case "mail": return <>
      <Path {...pen} fill={iris} d="M13 31 45 10q3-2 6 0l32 21v31q0 6-6 6H19q-6 0-6-6Z"/>
      <Path {...pen} fill={paper} d="M24 46V20q0-4 4-4h40q4 0 4 4v26Z"/>
      <Path {...pen} d="M35 27h26m-26 8h15"/>
      <Path {...pen} fill={lilac} d="m13 31 35 21 35-21v31q0 6-6 6H19q-6 0-6-6Z"/>
      <Path {...pen} fill={paper} d="m16 65 27-20q5-4 10 0l27 20q-2 3-6 3H22q-4 0-6-3Z"/>
      <Path {...pen} fill={apricot} d="M68 17a9 9 0 1 1 18 0 9 9 0 1 1-18 0"/>
    </>;
    case "phone": return <>
      <Path {...pen} fill={iris} d="M26 8h27q9 0 9 9v44q0 9-9 9H26q-9 0-9-9V17q0-9 9-9Z"/>
      <Path {...pen} fill={paper} d="M23 17h33v42H23Z"/>
      <Path {...pen} d="M36 64h6M30 39h.5m5 0h.5"/>
      <Path {...pen} fill={gold} d="M53 18h21q11 0 11 12v8q0 11-11 11H59L47 56l2-8q-8-2-8-12v-7q0-11 12-11Z"/>
      <Path {...pen} strokeWidth={4} d="M54 33h.3m9 0h.3m9 0h.3"/>
    </>;
    case "device": case "terminal": return <>
      <Path {...pen} fill={iris} d="M13 55V22q0-9 8-9h54q8 0 8 9v33Z"/>
      <Path {...pen} fill={kind === "terminal" ? ink : paper} d="M20 20h56v35H20Z"/>
      {kind === "terminal" ? <Path {...pen} stroke={mint} strokeWidth={4} d="m32 29 9 8-9 8m17 0h13"/> : <>
        <Path {...pen} strokeWidth={4} d="M34 32v3m18-3v3m-14 7q5 6 10 0"/>
        <Path {...pen} fill={gold} d="m61 42 24 9-9 4 4 8-6 3-4-8-6 7Z"/>
      </>}
      <Path {...pen} fill={lilac} d="M6 55h84q-1 12-14 12H20Q7 67 6 55Z"/>
      <Path {...pen} d="M39 60h18"/>
    </>;
    case "edit": case "memory": case "review": return <>
      <Path {...pen} fill={iris} d="M22 11h41q6 0 6 6v47q0 6-6 6H22q-6 0-6-6V17q0-6 6-6Z"/>
      <Path {...pen} fill={paper} d="M25 8h38q5 0 5 6v44q0 5-5 5H25Z"/>
      <Path {...pen} d="M12 23h17m-17 13h17M12 50h17m9-28h19M38 31h14"/>
      {kind === "edit" ? <>
        <Path {...pen} fill={gold} d="m48 66 3-15 26-30q3-4 9 1 6 5 2 9L62 61Z"/>
        <Path {...pen} d="m51 51 11 10m10-34 10 9M48 66l5-7 3 4Z"/>
      </> : kind === "memory" ? <>
        <Path {...pen} fill={apricot} d="M50 52c-14-17 8-22 14-12 8-11 27-3 14 12L64 66Z"/>
      </> : <>
        <Path {...pen} fill={mint} d="M51 52a17 17 0 1 0 34 0 17 17 0 1 0-34 0"/>
        <Path {...pen} strokeWidth={4} d="m60 52 6 6 10-12"/>
      </>}
    </>;
    case "cloud": return <>
      <Path {...pen} fill={lilac} d="M25 64C2 63 3 32 24 31 29 4 68 3 71 31c22-1 22 33 0 33Z"/>
      <Path {...pen} fill={paper} d="M26 57C7 57 6 31 25 30 32 3 66 6 71 29c20 0 20 28 0 28Z"/>
      <Path {...pen} strokeWidth={4} d="M35 33v3m24-3v3m-20 7q8 8 16 0"/>
    </>;
    case "team": case "chat": return <>
      <Path {...pen} fill={kind === "team" ? apricot : gold} d="M48 9h25q13 0 13 13v9q0 8-7 12l2 10-16-8H48q-13 0-13-13V22q0-13 13-13Z"/>
      <Path {...pen} strokeWidth={4} d="M55 22v2m16-2v2m-12 6q4 4 8 0"/>
      <Path {...pen} fill={lilac} d="M23 27h25q16 0 16 15v6q0 14-15 14H31l-14 8 1-10q-10-4-10-14v-5q0-14 15-14Z"/>
      <Path {...pen} strokeWidth={4} d="M23 42v2m22-2v2m-16 6q5 5 10 0"/>
    </>;
    case "folder": case "files": return <>
      <Path {...pen} fill={gold} d="M12 58V22q0-7 7-7h19l9 9h28q7 0 7 7v27Z"/>
      <Path {...pen} fill={paper} d="m23 47 1-18 46-12 5 30Z"/>
      <Path {...pen} fill={kind === "folder" ? "#FFDA77" : lilac} d="M12 58 8 40q-1-6 6-6h68q7 0 6 6l-5 20q-2 7-10 7H22q-8 0-10-9Z"/>
      <Path {...pen} d="M40 45h16"/>
    </>;
    case "privacy": case "key": return <>
      <Path {...pen} fill={lilac} d="M48 6q11 9 30 12v18q0 21-30 35-30-14-30-35V18Q37 15 48 6Z"/>
      <Path {...pen} fill={paper} d="M48 15q10 7 22 9v12q0 15-22 26-22-11-22-26V24q12-2 22-9Z"/>
      {kind === "key" ? <><Path {...pen} d="M41 34v-4a7 7 0 0 1 14 0v4"/><Path {...pen} fill={gold} d="M36 34h24v15H36Z"/><Path {...pen} d="M48 40v3"/></>
        : <Path {...pen} strokeWidth={5} d="m37 37 8 8 14-16"/>}
    </>;
    case "account": return <>
      <Path {...pen} fill={lilac} d="M51 32c29 0 36 35 24 35H20c-13 0-4-35 24-35Z"/>
      <Path {...pen} fill={paper} d="M27 27a21 21 0 1 1 42 0 21 21 0 1 1-42 0"/>
      <Path {...pen} strokeWidth={4} d="M39 23v2m18-2v2m-14 9q5 5 10 0"/>
    </>;
    case "usage": return <>
      <Path {...pen} fill={iris} d="M13 55h20V39H13Zm24 0h20V29H37Zm24 0h20V14H61Z"/>
      <Path {...pen} fill={lilac} d="M7 55h81v5q0 6-6 6H13q-6 0-6-6Z"/>
      <Path {...pen} fill={gold} d="M8 26a15 15 0 1 1 30 0 15 15 0 1 1-30 0Z"/>
      <Path {...pen} d="m23 18 6 8-6 8-6-8Z"/>
    </>;
    case "alert": return <>
      <Path {...pen} fill={gold} d="M40 18a8 8 0 1 1 16 0M37 57a11 11 0 0 0 22 0Z"/>
      <Path {...pen} fill={gold} d="M25 36C25 5 71 5 71 36q0 9 8 14 6 8-6 8H23q-12 0-6-8 8-5 8-14Z"/>
      <Path {...pen} d="M13 35q-1-11 6-17m64 17q1-11-6-17M38 34v3m20-3v3m-15 7q5 5 10 0"/>
    </>;
    case "warning": return <>
      <Path {...pen} fill={apricot} d="M40 13q8-13 16 0l31 46q3 9-7 9H16q-10 0-7-9Z"/>
      <Path {...pen} fill="#FFDD89" d="M40 11q8-12 16 0l30 42q4 9-6 9H16q-10 0-6-9Z"/>
      <Path {...pen} strokeWidth={6} d="M48 26v13m0 10v.5"/>
    </>;
    case "model": return <>
      <Path {...pen} d="M48 9v17M10 39H5v12h5m76-12h5v12h-5"/>
      <Path {...pen} fill={apricot} d="M42 10a6 6 0 1 1 12 0 6 6 0 1 1-12 0"/>
      <Path {...pen} fill={iris} d="M27 21h42q16 0 16 16v15q0 16-16 16H27q-16 0-16-16V37q0-16 16-16Z"/>
      <Path {...pen} fill={paper} d="M33 30h30q13 0 13 13v2q0 13-13 13H33q-13 0-13-13v-2q0-13 13-13Z"/>
      <Path {...pen} strokeWidth={4} d="M36 40v3m24-3v3m-17 6q5 5 10 0"/>
    </>;
    case "send": return <>
      <Path {...pen} fill={gold} d="M7 33 84 8 62 68 43 49 29 59l-2-18Z"/>
      <Path {...pen} fill={paper} d="M7 33 84 8 27 41Z"/>
      <Path {...pen} fill={apricot} d="m27 41 57-33-45 36 4 5-14 10Z"/>
    </>;
  }
}

export type Spot = "chat" | "cloud" | "team" | "mail" | "phone" | "key" | "device" | "terminal" | "edit"
  | "memory" | "review" | "folder" | "files" | "privacy" | "account" | "usage" | "alert" | "warning" | "model" | "send";

export function SpotArt({ kind, size = 56 }: { kind: Spot; size?: number }) {
  return <Svg width={size} height={size * .84} viewBox="0 0 96 80" accessible={false}>
    <Path fill={ink} opacity={.15} d="M10 69c0-7 76-7 76 0s-76 7-76 0Z"/>
    {drawing(kind)}
    <Path {...pen} strokeWidth={2} fill={gold} d="M79 3q1 9 11 11-10 2-11 11-1-9-11-11 10-2 11-11Z"/>
    <Path {...pen} fill={mint} strokeWidth={2} d="M6 57a4 4 0 1 1 8 0 4 4 0 1 1-8 0"/>
  </Svg>;
}
