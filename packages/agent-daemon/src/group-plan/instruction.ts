// Keep structured file metadata distinct from the actual assignment, including
// steps stored before input paths became hints. Never discard an output line.
const INPUT_LABEL = "输入路径线索（请核对实际位置）";

export function inputHint(inputs: string[]) {
  return INPUT_LABEL + JSON.stringify(inputs);
}

export function assignmentText(instruction: string) {
  return instruction.split("\n").filter(line =>
    !line.startsWith(INPUT_LABEL) && !line.startsWith("必需输入文件：")).join("\n");
}
