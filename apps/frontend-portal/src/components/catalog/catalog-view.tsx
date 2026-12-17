"use client";

import { PageHeader } from "@/components/common/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PoliciesTab } from "./policies-tab";
import { ResourcesTab } from "./resources-tab";
import { ScopesTab } from "./scopes-tab";

export function CatalogView() {
  return (
    <>
      <PageHeader
        title="Scopes & APIs"
        description="OAuth scopes, API resources (audiences), application permissions and token policies."
      />
      <Tabs defaultValue="scopes">
        <TabsList>
          <TabsTrigger value="scopes">Scopes</TabsTrigger>
          <TabsTrigger value="resources">API resources & permissions</TabsTrigger>
          <TabsTrigger value="policies">Token policies</TabsTrigger>
        </TabsList>
        <TabsContent value="scopes" className="mt-6">
          <ScopesTab />
        </TabsContent>
        <TabsContent value="resources" className="mt-6">
          <ResourcesTab />
        </TabsContent>
        <TabsContent value="policies" className="mt-6">
          <PoliciesTab />
        </TabsContent>
      </Tabs>
    </>
  );
}
