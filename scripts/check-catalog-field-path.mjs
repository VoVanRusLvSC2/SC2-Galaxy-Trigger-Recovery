import assert from 'node:assert/strict';
import { convertGalaxyToTriggers, convertTriggersToGalaxy } from '../src/conversion/index.mjs';

const parameterTypes = ['int', 'catalogentry', 'catalogfieldpath', 'int', 'string'];
const nativeFunctionId = '03D7A0F2';
const parameterIds = ['00000747', '00000748', '479AF09B', '00000750', '00000751'];
const triggerData = `<TriggerData>
  <Standard Id="Ntve"/>
  <Root><Item Type="FunctionDef" Library="Ntve" Id="${nativeFunctionId}"/></Root>
  <Element Type="FunctionDef" Id="${nativeFunctionId}">
    <Identifier>CatalogFieldValueSet</Identifier>
    <FlagNative/><FlagAction/>
    ${parameterIds.map((id) => `<Parameter Type="ParamDef" Library="Ntve" Id="${id}"/>`).join('')}
  </Element>
  ${parameterIds
    .map(
      (id, index) => `<Element Type="ParamDef" Id="${id}">
        <ParameterType><Type Value="${parameterTypes[index]}"/></ParameterType>
      </Element>`,
    )
    .join('')}
</TriggerData>`;
const input = {
  script: `void gf_SetResourceType() {
    CatalogFieldValueSet(0, "MineralField", "Flags[0].ResourceType", 0, "Minerals");
  }`,
  header: '',
  libraryId: 'Map',
  strictSymbols: true,
  guiRecoveryMode: 'preserve-source',
  dependencyLibraries: [
    { sourcePath: 'TriggerLibs/NativeLib.TriggerLib', triggerData, triggerStrings: '' },
  ],
  galaxyDeclarations: [
    {
      fileName: 'TriggerLibs/natives.galaxy',
      text: 'native void CatalogFieldValueSet(int catalog, string entry, string fieldPath, int player, string value);',
    },
  ],
};

const recovered = await convertGalaxyToTriggers(input);
const xml = recovered.output.triggerData;
const params = [...xml.matchAll(/<Element Type="Param"[^>]*>[\s\S]*?<\/Element>/gu)].map(
  ([element]) => element,
);
const fieldPath = params.find((element) =>
  element.includes('<Value>Flags[0].ResourceType</Value>'),
);
assert.match(fieldPath ?? '', /<ValueType Type="catalogfieldpath"\/>/u);
const plainString = params.find((element) => element.includes('<Value>Minerals</Value>'));
assert.match(plainString ?? '', /<ValueType Type="string"\/>/u);
assert.doesNotMatch(xml, /<(?:ScriptCode|CustomScript)\b/u);

const regenerated = await convertTriggersToGalaxy(xml, {
  ...input,
  ...recovered.output.generationOptions,
  triggerStrings: recovered.output.triggerStrings,
});
assert.match(
  regenerated.output.script,
  /CatalogFieldValueSet\(0, "MineralField", "Flags\[0\]\.ResourceType", 0, "Minerals"\)/u,
);
console.log('Catalog field paths retain their native GUI type and round-trip as Galaxy strings.');
