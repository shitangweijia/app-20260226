export default function CountdownSalePage() {
  // 根据文档 "Page title" 部分："The page title should be short and describe the general purpose of the page."
  // 我们将页面标题（heading）从 "Additional page" 改为描述页面单一目的的 "Countdown Sale"
  return (
    <s-page heading="Countdown Sale"> 
      {/* 主区域：根据文档 "Try to limit each page to a single purpose."，本页面专注于创建和管理倒计时活动 */}
      <s-section heading="Create a Flash Sale">
        {/* 表单区域：用于设置活动核心参数 */}
        <s-stack spacing="loose">
          {/* 活动名称 */}
          <s-text-field
            label="Campaign Name"
            help-text="e.g., 'Black Friday Blitz' or 'Weekend Deal'"
            value=""
            onChange={() => {}}
          />
          {/* 折扣产品选择 (简化示例) */}
          <s-select
            label="Select Product"
            options={[
              {label: 'Product A', value: 'a'},
              {label: 'Product B', value: 'b'},
            ]}
            value=""
            onChange={() => {}}
          />
          {/* 折扣设置 */}
          <s-text-field
            type="number"
            label="Discount Percentage"
            suffix="%"
            value=""
            onChange={() => {}}
          />
          
          {/* 核心功能：倒计时器设置 */}
          {/* 这实现了您“倒计时销售”功能的核心部分 */}
          <s-stack spacing="tight">
            <s-heading size="small">Set Countdown Timer</s-heading>
            <s-layout>
              <s-layout-section secondary>
                <s-date-picker
                  label="Sale Ends On"
                  value={new Date().toISOString().split('T')[0]} // 转换为 "YYYY-MM-DD" 格式
                  onChange={() => {}}
                />
              </s-layout-section>
              <s-layout-section secondary>
                <s-time-picker
                  label="at"
                  value="23:59"
                  onChange={() => {}}
                />
              </s-layout-section>
            </s-layout>
            {/* 此处未来可接入动态倒计时UI组件 */}
            <s-banner status="info">
              Sale ends in: <strong>2 days, 14 hours, 30 minutes</strong>
            </s-banner>
          </s-stack>
            
            

          {/* 页面操作按钮：遵循文档 "Primary and secondary actions" 部分的指导 */}
          {/* 1. Clarity and predictability: 标签清晰可预测 */}
          {/* 2. Action led: 使用 {verb}+{noun} 格式 */}
          <s-layout-section>
            <s-button-group>
              <s-button primary onClick={() => {}}>
                Launch Campaign {/* 动词+名词：启动活动 */}
              </s-button>
              <s-button onClick={() => {}}>
                Save as Draft {/* 动词+名词：存为草稿 */}
              </s-button>
              {/* 次要操作 */}
              <s-button plain destructive onClick={() => {}}>
                Discard
              </s-button>
            </s-button-group>
          </s-layout-section>
        </s-stack>
      </s-section>

      {/* 侧边栏资源区：根据文档，这里适合放置辅助信息或次要功能 */}
      <s-section slot="aside" heading="活动与资源">
        <s-stack spacing="tight">
          {/* 显示已创建的活动列表，符合单一页面内管理相关任务的原则 */}
          <s-heading size="small">活动推广</s-heading>
          <s-list>
            <s-list-item>周中疯狂促销（6 小时后结束）清仓大甩卖（2 天后结束</s-list-item>
          </s-list>
          <s-divider />
          {/* 资源链接 */}
          <s-heading size="small">资源</s-heading>
          <s-unordered-list>
            <s-list-item>
              {/* <s-link
                href="https://shopify.dev/docs/apps/design-guidelines/navigation#app-nav"
                target="_blank"
              >
                App nav best practices
              </s-link> */}
            </s-list-item>
            {/* 新增一个相关资源链接 */}
            {/* <s-list-item>
              <s-link
                href="https://shopify.dev/docs/api/usage"
                target="_blank"
              >
                Shopify API Usage Guide
              </s-link>
            </s-list-item> */}
          </s-unordered-list>
        </s-stack>
      </s-section>
    </s-page>
  );
}