import { T, useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Eyebrow } from "../../components/ui/Eyebrow";

export function ThreadCreationFailedCard(props: {
  readonly reason: string;
  readonly onEditTask: () => void;
}) {
  const gt = useGT();
  return (
    <View className="gap-2.5 rounded-[20px] border border-border-subtle bg-card-alt p-4">
      <Eyebrow tone="danger">
        <T>Could not start task</T>
      </Eyebrow>
      <Text className="font-sans text-sm leading-normal text-foreground-secondary">
        {props.reason}
      </Text>
      <Text className="font-sans text-xs leading-normal text-foreground-secondary">
        {gt("Your prompt was kept in the project draft.")}
      </Text>
      <View className="flex-row">
        <Button label={gt("Edit task")} tone="primary" onPress={props.onEditTask} />
      </View>
    </View>
  );
}
