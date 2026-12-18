import { useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_ITEM_RADIUS } from "@/features/boomflow/constants";
import { useLibraryCreatorStore } from "@/features/boomflow/stores/library-creator-store";
import { cn } from "@/lib/utils";
import { inferPins, parsePinCsv } from "@/features/boomflow/data/pin-inference";
import type { PinDefinition, PinFunction, PinSide } from "@/features/boomflow/types";

const PIN_FUNCTIONS: PinFunction[] = [
  "VCC", "GND", "IO", "INPUT", "OUTPUT", "PASSIVE",
  "NC", "BIDIRECTIONAL", "OPEN_COLLECTOR", "OPEN_EMITTER", "POWER",
];

const PIN_SIDES: PinSide[] = ["left", "right", "top", "bottom"];

export function StepPinDefinition() {
  const { t } = useTranslation("library-creator");
  const pins = useLibraryCreatorStore((s) => s.pins);
  const selectedTemplate = useLibraryCreatorStore((s) => s.selectedTemplate);
  const pinCount = useLibraryCreatorStore((s) => s.pinCount);
  const setPins = useLibraryCreatorStore((s) => s.setPins);
  const updatePin = useLibraryCreatorStore((s) => s.updatePin);

  const [csvText, setCsvText] = useState("");
  const [activeTab, setActiveTab] = useState("manual");

  const handleInfer = useCallback(() => {
    if (!selectedTemplate) return;
    const inferred = inferPins(selectedTemplate, pinCount);
    setPins(inferred);
  }, [selectedTemplate, pinCount, setPins]);

  const handleParseCsv = useCallback(() => {
    const parsed = parsePinCsv(csvText);
    if (parsed.length > 0) {
      setPins(parsed);
    }
  }, [csvText, setPins]);

  const handleAddEmptyPins = useCallback(() => {
    const existing = pins.length;
    const toAdd = pinCount - existing;
    if (toAdd <= 0) return;
    const newPins: PinDefinition[] = [
      ...pins,
      ...Array.from({ length: toAdd }, (_, i) => ({
        pinNumber: String(existing + i + 1),
        pinName: `P${existing + i + 1}`,
        pinFunction: "IO" as PinFunction,
        side: "left" as PinSide,
      })),
    ];
    setPins(newPins);
  }, [pins, pinCount, setPins]);

  return (
    <div className="space-y-4">
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="manual">{t("manualEdit")}</TabsTrigger>
          <TabsTrigger value="infer">{t("smartInfer")}</TabsTrigger>
          <TabsTrigger value="csv">{t("csvImport")}</TabsTrigger>
        </TabsList>

        <TabsContent value="manual" className="mt-3 space-y-3">
          <div className="flex items-center gap-2">
            <p className="text-sm text-muted-foreground">
              {t("pinsOfTotal", { defined: pins.length, total: pinCount })}
            </p>
            {pins.length < pinCount && (
              <Button variant="outline" size="sm" onClick={handleAddEmptyPins}>
                <IconPlaceholder lucide="Plus" hugeicons="PlusSignIcon" remixicon="RiAddLine" />
                {t("addMissingPins")}
              </Button>
            )}
          </div>
        </TabsContent>

        <TabsContent value="infer" className="mt-3 space-y-3">
          <p className="text-sm text-muted-foreground">
            {t("inferPinsDesc", { name: selectedTemplate?.name ?? "none", count: pinCount })}
          </p>
          <Button onClick={handleInfer} disabled={!selectedTemplate}>
            <IconPlaceholder lucide="Sparkles" hugeicons="Magic02Icon" remixicon="RiMagicLine" />
            {t("inferPins")}
          </Button>
        </TabsContent>

        <TabsContent value="csv" className="mt-3 space-y-3">
          <div className="space-y-2">
            <Label>{t("csvColumnsHint")}</Label>
            <Textarea
              rows={6}
              placeholder={"pin,name,function,side\n1,VCC,VCC,left\n2,GND,GND,left\n3,OUT,OUTPUT,right"}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
            />
          </div>
          <Button onClick={handleParseCsv} disabled={!csvText.trim()}>
            <IconPlaceholder lucide="FileSpreadsheet" hugeicons="File02Icon" remixicon="RiFileTextLine" />
            {t("parseCsv")}
          </Button>
        </TabsContent>
      </Tabs>

      {/* Pin table */}
      {pins.length > 0 && (
        <ScrollArea className={cn("h-[clamp(240px,55vh,720px)] overflow-hidden border", SHADCN_ITEM_RADIUS)}>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left">
                <th className="w-16 px-2 py-1.5 font-medium">{t("pinHash")}</th>
                <th className="px-2 py-1.5 font-medium">{t("pinName")}</th>
                <th className="w-36 px-2 py-1.5 font-medium">{t("pinFunction")}</th>
                <th className="w-28 px-2 py-1.5 font-medium">{t("pinSide")}</th>
              </tr>
            </thead>
            <tbody>
              {pins.map((pin, index) => (
                <tr key={index} className="border-b last:border-0">
                  <td className="px-2 py-1">
                    <Input
                      className="text-xs"
                      value={pin.pinNumber}
                      onChange={(e) => updatePin(index, { pinNumber: e.target.value })}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <Input
                      className="text-xs"
                      value={pin.pinName}
                      onChange={(e) => updatePin(index, { pinName: e.target.value })}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <Select
                      value={pin.pinFunction}
                      onValueChange={(v) => updatePin(index, { pinFunction: v as PinFunction })}
                    >
                      <SelectTrigger className="text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {PIN_FUNCTIONS.map((fn) => (
                            <SelectItem key={fn} value={fn}>{fn}</SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </td>
                  <td className="px-2 py-1">
                    <Select
                      value={pin.side}
                      onValueChange={(v) => updatePin(index, { side: v as PinSide })}
                    >
                      <SelectTrigger className="text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {PIN_SIDES.map((side) => (
                            <SelectItem key={side} value={side}>{side}</SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      )}
    </div>
  );
}
