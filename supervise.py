from collections import defaultdict
import json, bisect, os
from datetime import datetime
import requests  # For sending the ntfy push notification

def load_data(file_path):
    """Read the ledger entries straight from the app's data folder (no OneDrive needed)."""
    try:
        with open(file_path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        print(f"Error: could not read {file_path}: {e}")
        exit(1)

def daydifference(date1, date2):
    try:
        date_format = "%Y-%m-%d"
        d1 = datetime.strptime(date1, date_format)
        d2 = datetime.strptime(date2, date_format)
        delta = d2 - d1
        return delta.days
    except ValueError as e:
        print(f"Error: {e}")
        return None

def categorize(lowbound, highbound, number):
    boundaries = [lowbound, highbound]
    categories = ["High", "Medium", "Low"]
    return categories[bisect.bisect_right(boundaries, number)]

def check_crucial(role):
    attributes = ['role', 'dateApplied', 'roleDescription', 'poc', 'pocDetails', 'link']
    missing_attributes = [attr for attr in attributes if not role.get(attr)]
    return missing_attributes if missing_attributes else None

def parse_data(data):
    memos = []
    for role in data:
        # Check For Roles
        if role.get('status') == 'planned' and not role.get('deadline') or role.get('status') == 'planned' and not role.get('role'):
            looktext = "Look for newly posted internship postings."
            submemo = {"trigger":"look_for_roles", "role": role.get('role'), "company": role.get('company'), "urgency": "Low", "text": looktext}
            memos.append(submemo)

        # Upcoming deadlines
        if role.get('status') == 'planned' and role.get('deadline'):
            current_date = datetime.now().strftime("%Y-%m-%d")
            days_left = daydifference(current_date, role.get('deadline'))
            deadlinetext = f"{days_left} days left until the deadline."
            submemo = {"trigger":"deadline", "role": role.get('role'), "company": role.get('company'), "urgency": categorize(10, 30, days_left), "text": deadlinetext}
            memos.append(submemo)

        # Missing info
        if role.get('status') == 'applied' and check_crucial(role) is not None:
            missing_info = check_crucial(role)
            missingtext = f"Missing crucial information: {', '.join(missing_info)}."
            submemo = {"trigger":"missing_info", "role": role.get('role'), "company": role.get('company'), "urgency": "High", "text": missingtext}
            memos.append(submemo)

        # Check application status
        if role.get('status') == 'applied' and daydifference(datetime.now().strftime("%Y-%m-%d"), role.get('dateApplied')) > 30:
            checktext = f"More than 30 days since application, check in with {role.get('poc')} ({role.get('pocDetails')})."
            submemo = {"trigger":"check_status", "role": role.get('role'), "company": role.get('company'), "urgency": "Medium", "text": checktext}
            memos.append(submemo)

        # No Response from contact
        if role.get('lastContact'):
            if daydifference(datetime.now().strftime("%Y-%m-%d"), role.get('lastContact')) > 10:
                contacttext = f"No response from {role.get('poc')} ({role.get('pocDetails')}) in over 10 days."
                submemo = {"trigger":"no_response", "role": role.get('role'), "company": role.get('company'), "urgency": "High", "text": contacttext}
                memos.append(submemo)

        # Plan Interview
        if role.get('status') == 'interview' and role.get('plannedContact'):
            daysuntil = daydifference(datetime.now().strftime("%Y-%m-%d"), role.get('plannedContact'))
            interviewtxt = f"Reminder of interview Scheduled in {daysuntil} days.\n Current Notes: {role.get('notes')}"
            submemo = {"trigger":"interview", "role": role.get('role'), "company": role.get('company'), "urgency": categorize(3, 7, daysuntil), "text": interviewtxt}
            memos.append(submemo)

    return memos

def generate_digest(memos):
    if not memos:
        return "No action items or alerts for today!"

    urgency_rank = {"High": 1, "Medium": 2, "Low": 3}

    trigger_order = [
        "interview",
        "no_response",
        "missing_info",
        "deadline",
        "check_status",
        "look_for_roles",
    ]

    trigger_titles = {
        "interview": "Upcoming Interviews",
        "no_response": "Pending Contact Responses",
        "missing_info": "Missing Application Info",
        "deadline": "Upcoming Deadlines",
        "check_status": "Status Check-ins",
        "look_for_roles": "Roles to Search",
    }

    # Group by trigger
    grouped_memos = defaultdict(list)
    for memo in memos:
        grouped_memos[memo["trigger"]].append(memo)

    # Sort triggers by custom order
    sorted_triggers = sorted(
        grouped_memos.keys(),
        key=lambda t: trigger_order.index(t) if t in trigger_order else len(trigger_order),
    )

    digest = []
    digest.append("=================================\n")

    for trigger in sorted_triggers:
        items = grouped_memos[trigger]

        # Sort items inside group by urgency: High -> Medium -> Low
        items_sorted = sorted(items, key=lambda x: urgency_rank.get(x.get("urgency"), 99))

        title = trigger_titles.get(trigger, f"📌 {trigger.replace('_', ' ').title()}")
        digest.append(title)
        digest.append("-" * len(title))

        for item in items_sorted:
            role_str = f" ({item['role']})" if item.get("role") else ""
            urgency_tag = f"[{item['urgency'].upper()}] "
            if trigger == 'look_for_roles':
                digest.append(f" • {item['company']}{role_str}")
            else:
                digest.append(f" • {item['company']}{role_str}: {item['text']}")

        digest.append("")  # Blank line between trigger sections

    return "\n".join(digest).strip()

def send_ntfy_notification(topic, message, title="Daily Job Search Digest", tags="briefcase,robot"):
    """Publishes the formatted message to an ntfy topic."""
    url = f"https://ntfy.sh/{topic}"
    try:
        response = requests.post(
            url,
            data=message.encode('utf-8'),
            headers={
                "Title": title,
                "Tags": tags,
                "Priority": "default"
            }
        )
        if response.status_code == 200:
            print(f"Successfully sent digest to ntfy topic '{topic}'.")
        else:
            print(f"Failed to send notification. HTTP Status: {response.status_code}")
    except Exception as e:
        print(f"Error sending ntfy notification: {e}")

def main():
    # Path to one user's entries file, e.g. ./data/u/<user-id>/entries.json
    json_file = os.environ.get("LEDGER_ENTRIES_FILE", "data.json")
    data = load_data(json_file)

    if data is not None:
        memos = parse_data(data)
        digest_output = generate_digest(memos)

        # Print locally for verification
        print(digest_output)

        # --- Send via ntfy ---
        # Replace 'my_secret_job_tracker_topic' with a unique topic name of your choice
        NTFY_TOPIC = os.environ.get("NTFY_TOPIC", "change-me-to-a-long-random-topic")
        
        send_ntfy_notification(
            topic=NTFY_TOPIC,
            message=digest_output,
            title="Daily Job Search Digest",
            tags="briefcase,calendar"
        )

if __name__ == "__main__":
    main()