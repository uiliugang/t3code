import { useNavigation } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { AccountView } from "../cloud/AccountView";

/** Opens sign-in, or the account profile when signed in. Android shows it as a route. */
export function openAccount() {
  rootNavigationRef.navigate("SettingsAuth");
}

export function AccountSheetHost() {
  return null;
}

export function AccountRouteScreen() {
  const navigation = useNavigation();
  return <AccountView onClose={() => navigation.goBack()} />;
}
