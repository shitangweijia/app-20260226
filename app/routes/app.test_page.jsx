import { useState, useEffect } from "react";
import { AppProvider, Page, Card, Text, Box } from "@shopify/polaris";
import enTranslations from '@shopify/polaris/locales/en.json';
import '@shopify/polaris/build/esm/styles.css';

// 倒计时组件（纯Polaris组件）
function CountDownTimer({ endTime }) {
  const [timeLeft, setTimeLeft] = useState({
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 0,
    isOver: false,
  });

  useEffect(() => {
    const calc = () => {
      const diff = new Date(endTime).getTime() - Date.now();
      if (diff <= 0) {
        setTimeLeft((prev) => ({ ...prev, isOver: true }));
        return;
      }
      setTimeLeft({
        days: Math.floor(diff / 86400000),
        hours: Math.floor((diff % 86400000) / 3600000),
        minutes: Math.floor((diff % 3600000) / 60000),
        seconds: Math.floor((diff % 60000) / 1000),
        isOver: false,
      });
    };
    calc();
    const t = setInterval(calc, 1000);
    return () => clearInterval(t);
  }, [endTime]);

  if (timeLeft.isOver) return <Text tone="critical">活动已结束</Text>;

  return (
    <Box padding="300">
      <Text variant="headingMd">限时促销倒计时</Text>
      <Box display="flex" gap="200" marginTop="100">
        <Card><Text alignment="center">{timeLeft.days}天</Text></Card>
        <Card><Text alignment="center">{timeLeft.hours}时</Text></Card>
        <Card><Text alignment="center">{timeLeft.minutes}分</Text></Card>
        <Card><Text alignment="center">{timeLeft.seconds}秒</Text></Card>
      </Box>
    </Box>
  );
}

// 页面外层套 AppProvider
export default function TestPage() {
  const promotionEndTime = "2026-6-18 18:30:00";
  return (
    <AppProvider i18n={enTranslations}>
      <Page title="测试页">
        <Card sectioned>
          <CountDownTimer endTime={promotionEndTime} />
        </Card>
      </Page>
    </AppProvider>
  );
}