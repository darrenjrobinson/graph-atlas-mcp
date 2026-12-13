// parseCsdl() runs every night in collect.yml, and its output is diffed against the
// committed snapshot: a parser that reads the same XML differently shows up as schema
// changes and is published as a data release. fast-xml-parser is a devDependency, so its
// updates look harmless; this fixture pins what the snapshot format depends on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsdl, summarize } from '../scripts/parse-csdl.js';

// Every element the parser forces into an array appears here once on its own and once in a
// group, because "one child" is where an XML-to-object parser changes shape.
const CSDL = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="microsoft.graph" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EnumType Name="riskLevel">
        <Member Name="low" Value="0" />
        <Member Name="medium" Value="1" />
        <Member Name="high" Value="2" />
      </EnumType>
      <EnumType Name="singleFlag" IsFlags="true" UnderlyingType="Edm.Int64">
        <Member Name="only" Value="1" />
      </EnumType>
      <EntityType Name="entity" Abstract="true">
        <Key><PropertyRef Name="id" /></Key>
        <Property Name="id" Type="Edm.String" Nullable="false" />
      </EntityType>
      <EntityType Name="directoryObject" BaseType="microsoft.graph.entity" OpenType="true">
        <Property Name="deletedDateTime" Type="Edm.DateTimeOffset" />
      </EntityType>
      <EntityType Name="group" BaseType="microsoft.graph.directoryObject" HasStream="true">
        <Property Name="displayName" Type="Edm.String" />
        <Property Name="mailEnabled" Type="Edm.Boolean" Nullable="false" />
        <NavigationProperty Name="members" Type="Collection(microsoft.graph.directoryObject)" />
        <NavigationProperty Name="photo" Type="microsoft.graph.profilePhoto" ContainsTarget="true" />
        <Annotation Term="Org.OData.Core.V1.Description" String="A group" />
      </EntityType>
      <EntityType Name="profilePhoto" BaseType="microsoft.graph.entity">
        <NavigationProperty Name="owner" Type="microsoft.graph.group" />
      </EntityType>
      <ComplexType Name="identity">
        <Property Name="displayName" Type="Edm.String" />
      </ComplexType>
      <Function Name="delta" IsBound="true" IsComposable="true" EntitySetPath="bindingParameter">
        <Parameter Name="bindingParameter" Type="Collection(microsoft.graph.group)" />
        <ReturnType Type="Collection(microsoft.graph.group)" />
      </Function>
      <Function Name="delta" IsBound="true">
        <Parameter Name="bindingParameter" Type="Collection(microsoft.graph.directoryObject)" />
        <Parameter Name="token" Type="Edm.String" />
        <ReturnType Type="Collection(microsoft.graph.directoryObject)" />
      </Function>
      <Action Name="renew" IsBound="true">
        <Parameter Name="bindingParameter" Type="microsoft.graph.group" />
      </Action>
      <EntityContainer Name="GraphService">
        <EntitySet Name="groups" EntityType="microsoft.graph.group">
          <NavigationPropertyBinding Path="members" Target="directoryObjects" />
        </EntitySet>
        <EntitySet Name="directoryObjects" EntityType="microsoft.graph.directoryObject" />
        <Singleton Name="me" Type="microsoft.graph.directoryObject" />
        <FunctionImport Name="deltaImport" Function="microsoft.graph.delta" />
        <ActionImport Name="renewImport" Action="microsoft.graph.renew" />
      </EntityContainer>
    </Schema>
    <Schema Namespace="microsoft.graph.identityGovernance" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="workflow">
        <Property Name="version" Type="Edm.Int32" />
      </EntityType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

const FETCHED_AT = '2026-12-13T00:00:00.000Z';
const parse = (xml = CSDL) => parseCsdl(xml, { version: 'v1.0', fetchedAt: FETCHED_AT });

test('the snapshot header carries the version and fetch time it was given', () => {
  const snap = parse();
  assert.equal(snap.version, 'v1.0');
  assert.equal(snap.fetchedAt, FETCHED_AT);
});

test('entity types are keyed by namespace across every schema', () => {
  assert.deepEqual(Object.keys(parse().entityTypes), [
    'microsoft.graph.entity',
    'microsoft.graph.directoryObject',
    'microsoft.graph.group',
    'microsoft.graph.profilePhoto',
    'microsoft.graph.identityGovernance.workflow',
  ]);
});

test('an entity with one property parses the same shape as one with several', () => {
  const { entityTypes } = parse();
  assert.deepEqual(entityTypes['microsoft.graph.directoryObject'], {
    baseType: 'microsoft.graph.entity',
    abstract: false,
    openType: true,
    hasStream: false,
    properties: { deletedDateTime: { name: 'deletedDateTime', type: 'Edm.DateTimeOffset', nullable: true } },
    navigationProperties: {},
  });
  assert.deepEqual(entityTypes['microsoft.graph.group'], {
    baseType: 'microsoft.graph.directoryObject',
    abstract: false,
    openType: false,
    hasStream: true,
    properties: {
      displayName: { name: 'displayName', type: 'Edm.String', nullable: true },
      mailEnabled: { name: 'mailEnabled', type: 'Edm.Boolean', nullable: false },
    },
    navigationProperties: {
      members: { name: 'members', type: 'Collection(microsoft.graph.directoryObject)', containsTarget: false },
      photo: { name: 'photo', type: 'microsoft.graph.profilePhoto', containsTarget: true },
    },
  });
});

test('flags default to false and a missing base type is null', () => {
  const entity = parse().entityTypes['microsoft.graph.entity'];
  assert.equal(entity.baseType, null);
  assert.equal(entity.abstract, true);
  assert.equal(entity.properties.id.nullable, false);
  // a lone NavigationProperty is still a map entry, not a bare object
  assert.deepEqual(Object.keys(parse().entityTypes['microsoft.graph.profilePhoto'].navigationProperties), ['owner']);
});

test('complex types share the entity shape', () => {
  assert.deepEqual(parse().complexTypes['microsoft.graph.identity'].properties, {
    displayName: { name: 'displayName', type: 'Edm.String', nullable: true },
  });
});

test('enum member values stay strings, and a single member is still a member map', () => {
  const { enumTypes } = parse();
  assert.deepEqual(enumTypes['microsoft.graph.riskLevel'], {
    isFlags: false,
    underlyingType: 'Edm.Int32',
    members: { low: '0', medium: '1', high: '2' },
  });
  assert.deepEqual(enumTypes['microsoft.graph.singleFlag'], {
    isFlags: true,
    underlyingType: 'Edm.Int64',
    members: { only: '1' },
  });
});

test('function overloads are kept apart by their parameter types', () => {
  const { functions } = parse();
  assert.deepEqual(Object.keys(functions), [
    'microsoft.graph.delta(Collection(microsoft.graph.group))',
    'microsoft.graph.delta(Collection(microsoft.graph.directoryObject),Edm.String)',
  ]);
  assert.deepEqual(functions['microsoft.graph.delta(Collection(microsoft.graph.group))'], {
    isBound: true,
    isComposable: true,
    entitySetPath: 'bindingParameter',
    returnType: 'Collection(microsoft.graph.group)',
    parameters: [{ name: 'bindingParameter', type: 'Collection(microsoft.graph.group)' }],
  });
});

test('an action with one parameter and no return type', () => {
  assert.deepEqual(parse().actions['microsoft.graph.renew(microsoft.graph.group)'], {
    isBound: true,
    isComposable: false,
    entitySetPath: null,
    returnType: null,
    parameters: [{ name: 'bindingParameter', type: 'microsoft.graph.group' }],
  });
});

test('the entity container lists sets, singletons and imports', () => {
  const snap = parse();
  assert.deepEqual(snap.entitySets, {
    groups: 'microsoft.graph.group',
    directoryObjects: 'microsoft.graph.directoryObject',
  });
  assert.deepEqual(snap.singletons, { me: 'microsoft.graph.directoryObject' });
  assert.deepEqual(snap.functionImports, { deltaImport: 'microsoft.graph.delta' });
  assert.deepEqual(snap.actionImports, { renewImport: 'microsoft.graph.renew' });
});

test('line endings do not change the result', () => {
  assert.deepEqual(parse(CSDL.replaceAll('\n', '\r\n')), parse());
});

test('summarize counts entity and complex properties together', () => {
  assert.deepEqual(summarize(parse()), {
    entity_count: 5,
    property_count: 6,
    enum_count: 2,
    enum_value_count: 4,
  });
});
