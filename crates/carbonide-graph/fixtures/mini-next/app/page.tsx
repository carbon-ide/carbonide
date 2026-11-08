import { Button } from "@/components/Button";
import { greet } from "@/lib/greet";

export default function Page() {
  const name = "world";
  if (name) {
    greet(name);
  } else {
    greet("anon");
  }
  try {
    greet(name);
  } catch (error) {
    throw error;
  }
  for (let i = 0; i < 1; i++) {
    greet(name);
  }
  return <Button label={name} />;
}
