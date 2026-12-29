import fs from 'node:fs';
import {TOOLS} from '../src/adapters/mcp.mjs';

const target=new URL('../docs/MCP.md',import.meta.url);
const code=value=>'`'+value+'`';
const names=list=>list.map(code).join('、')||'—';
const lines=[
  '# CoDot MCP 工具索引','',
  '由实际的 `tools/list` 生成。修改工具定义后运行 `npm run docs:mcp` 更新本页。下表列出顶层字段，批次内的每条任务及审批仍须满足各自的约束。','',
  '| 工具 | 必填字段 | 可选字段 |','| --- | --- | --- |',
];
const seen=new Set();
for(const {name,inputSchema:schema} of TOOLS.toSorted((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
  const required=schema.required||[];
  if(seen.has(name)||required.some(key=>!Object.hasOwn(schema.properties,key)))
    throw Error('Duplicate tool name or missing field in '+name);
  seen.add(name);
  const optional=Object.keys(schema.properties).filter(k=>!required.includes(k));
  lines.push('| '+code(name)+' | '+names(required)+' | '+names(optional)+' |');
}
const contents=lines.join('\n')+'\n';
if(process.argv.includes('--check')){
  if(fs.readFileSync(target,'utf8').replaceAll('\r\n','\n')!==contents)
    throw Error('MCP reference is stale. Run npm run docs:mcp and commit docs/MCP.md.');
}else fs.writeFileSync(target,contents);
